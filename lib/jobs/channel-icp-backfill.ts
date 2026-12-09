/**
 * Writes the audience profile of channels a match run stored but never read.
 *
 * `findAudienceChannels` keeps three times what one batch can show and reads the
 * first slice. The surplus used to die with the run: the search units were spent,
 * the subscriber band had already accepted the channel, and the next search paid
 * for the same discovery again. It is now stored in the catalog, and this job is
 * what makes it reachable — `reuseStoredCreators` only answers with rows that
 * have a `channelIcp`, a usable contact, and a recent `lastActiveAt`.
 *
 * The daily language backfill (`scripts/backfill-creator-languages.ts`) already
 * fills the activity and the language. This one only writes what it cannot: the
 * profile, its domain, its embedding, and the public contact.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { discardCreatorIfUnreachable } from "@/lib/creators/contact";
import { writeChannelDomain } from "@/lib/icp/channel-domain";
import { writeChannelIcpDetailed } from "@/lib/icp/channel-icp";
import { channelIcpWaitingWhere, holdChannelIcp } from "@/lib/icp/icp-hold";
import { mapPool } from "@/lib/icp/map-pool";
import { discoverPublicEmail } from "@/lib/icp/public-email";
import { rememberCreatorEmbedding } from "@/lib/icp/vector-search";
import { enqueueProcessingJob } from "@/lib/jobs/queue";
import { isCancelled, markRunning } from "@/lib/jobs/progress";

/** Every second hour, off the fill-pool and harvest clocks. */
export const CHANNEL_ICPS_CRON = "25 */2 * * *";

/** Profiles kept per run. Each is one model call, so the cap is a spend cap. */
const RUN_LIMIT = (() => {
  const parsed = Number(process.env.CHANNEL_ICPS_BACKFILL_MAX);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 200;
})();

/** How long one run may hold the worker before the rest waits for the next tick. */
const RUN_BUDGET_MS = 15 * 60 * 1000;

/** Network calls in flight, same pool the match enrichment uses. */
const CONCURRENCY = 4;

const BATCH = 25;

/** Rows nothing has described yet. Same bar as the catalog reuse path. */
const PENDING: Prisma.CreatorWhereInput = {
  channelIcp: { equals: Prisma.DbNull },
  hidden: false,
  /* A row the model could not describe waits out the retry window instead of
     taking the front of every run's budget. */
  AND: [channelIcpWaitingWhere()],
};

type Candidate = {
  id: string;
  youtubeChannelId: string;
  channelName: string;
  description: string | null;
  keywords: string[];
  country: string | null;
};

/** A finished row needs a profile and a way to write to the channel. */
async function enrich(candidate: Candidate) {
  /* The crawl is a no-op once the channel was searched: `discoverPublicEmail`
     returns early unless the status is NOT_SEARCHED. */
  await discoverPublicEmail(candidate.id).catch((error) => {
    logger.warn("channel icp backfill contact skipped", {
      creatorId: candidate.id,
      message: error instanceof Error ? error.message : "unknown",
    });
  });
  const source = {
    id: candidate.youtubeChannelId,
    title: candidate.channelName,
    description: candidate.description || "",
    keywords: candidate.keywords,
    country: candidate.country,
  };
  let written = false;
  try {
    const { profile, generated } = await writeChannelIcpDetailed(source);
    if (!generated) {
      /* Nothing was written, so there is no profile to store and no embedding to
         compute. The row is parked, not rejected. */
      await holdChannelIcp(candidate.id);
    } else {
      const domain = await writeChannelDomain({ ...source, channelIcp: profile });
      await prisma.creator.update({
        where: { id: candidate.id },
        /* The hold is cleared on success: a retried row that finally got a real
           profile is not parked any more, and a stale timestamp would keep counting
           it as held in every diagnostic. */
        data: { channelIcp: profile, channelIcpHeldAt: null, ...(domain ? { channelDomain: domain } : {}) },
      });
      /* The embedding is computed from the profile, so it is written again now
         that there is one — `upsertMatchedChannel` ran when there was nothing. */
      await rememberCreatorEmbedding(candidate.id).catch((error) => {
        logger.warn("channel icp backfill embedding skipped", {
          creatorId: candidate.id,
          message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
        });
      });
      written = true;
    }
  } catch (error) {
    logger.error("channel icp backfill failed", {
      creatorId: candidate.id,
      message: error instanceof Error ? error.message : "unknown",
    });
  }
  /* Still no address to write to: the row was only ever a search hit, so it
     leaves the catalog instead of accumulating — unless it still has a site the
     crawl can read, or a profile write is still owed. */
  await discardCreatorIfUnreachable(candidate.id, { fromSharedPool: true }).catch((error) => {
    logger.warn("channel icp backfill discard skipped", {
      creatorId: candidate.id,
      message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
    });
  });
  return written;
}

export async function ensureChannelIcpBackfillJob() {
  const active = await prisma.processingJob.findFirst({
    where: { type: "WRITE_CHANNEL_ICPS", status: { in: ["QUEUED", "RUNNING"] } },
    select: { id: true },
  });
  if (active) return active.id;

  const latest = await prisma.processingJob.findFirst({
    where: { type: "WRITE_CHANNEL_ICPS", status: { in: ["COMPLETED", "PARTIALLY_COMPLETED"] } },
    orderBy: { completedAt: "desc" },
    select: { id: true, status: true },
  });
  /* A run stopped by its own budget is resumed, not restarted: the cursor is
     still where it stopped, so the next tick continues the same sweep. */
  if (latest?.status === "PARTIALLY_COMPLETED") {
    await prisma.processingJob.update({
      where: { id: latest.id },
      data: { status: "QUEUED", completedAt: null, cancelRequested: false },
    });
    await enqueueProcessingJob(latest.id);
    return latest.id;
  }

  const pending = await prisma.creator.count({ where: PENDING });
  if (pending === 0) return null;

  /* The queue drains by writing a profile, or by parking the row for a retry
     when the model does not answer. What stays behind is budget: `RUN_LIMIT`
     model calls per run, every second hour. Logged so the size of the wait is a
     number instead of an assumption. */
  logger.info("channel icp backfill queued", { pending, perRun: RUN_LIMIT });

  const job = await prisma.processingJob.create({
    data: {
      type: "WRITE_CHANNEL_ICPS",
      name: "Write audience profiles for stored channels",
      payload: { cursor: null },
      totalRecords: Math.min(pending, RUN_LIMIT),
    },
  });
  await enqueueProcessingJob(job.id);
  return job.id;
}

function readCursor(payload: unknown) {
  if (!payload || typeof payload !== "object") return null;
  const cursor = (payload as { cursor?: unknown }).cursor;
  return typeof cursor === "string" && cursor.length > 0 ? cursor : null;
}

export async function runChannelIcpBackfill(jobId: string) {
  const job = await prisma.processingJob.findUnique({ where: { id: jobId } });
  if (!job) throw new Error("Channel ICP backfill job is missing");
  if (!(await markRunning(jobId))) return;

  let cursor = readCursor(job.payload);
  let written = 0;
  let attempted = 0;
  let stopped = false;
  const deadline = Date.now() + RUN_BUDGET_MS;

  const writeProgress = async (status?: "COMPLETED" | "PARTIALLY_COMPLETED" | "FAILED" | "CANCELLED") => {
    await prisma.processingJob.update({
      where: { id: jobId },
      data: {
        payload: { cursor },
        processedRecords: attempted,
        successCount: written,
        failureCount: attempted - written,
        ...(status
          ? { status, completedAt: new Date(), progress: status === "COMPLETED" ? 100 : undefined }
          : { progress: Math.min(99, Math.round((attempted / Math.max(1, job.totalRecords || RUN_LIMIT)) * 100)) }),
      },
    });
  };

  try {
    while (!stopped) {
      if (await isCancelled(jobId)) break;
      const rows = await prisma.creator.findMany({
        where: cursor ? { AND: [{ id: { gt: cursor } }, PENDING] } : PENDING,
        orderBy: { id: "asc" },
        take: BATCH,
        select: {
          id: true,
          youtubeChannelId: true,
          channelName: true,
          description: true,
          keywords: true,
          country: true,
        },
      });
      if (rows.length === 0) break;
      await mapPool(rows, CONCURRENCY, async (row) => {
        if (stopped || attempted >= RUN_LIMIT) {
          stopped = true;
          return;
        }
        if (Date.now() >= deadline) {
          stopped = true;
          return;
        }
        if (await isCancelled(jobId)) {
          stopped = true;
          return;
        }
        attempted += 1;
        if (await enrich(row)) written += 1;
        cursor = row.id;
      });
      await writeProgress();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Writing channel profiles failed.";
    logger.error("channel icp backfill failed", { jobId, message });
    await writeProgress("FAILED");
    throw error;
  }

  const cancelled = await isCancelled(jobId);
  /* Anything left unread is not an error: the next tick picks it up from the
     cursor. Only a completed sweep — nothing pending — is COMPLETED. */
  const remaining = await prisma.creator.count({
    where: cursor ? { AND: [{ id: { gt: cursor } }, PENDING] } : PENDING,
  });
  const status = cancelled ? "CANCELLED" : remaining > 0 ? "PARTIALLY_COMPLETED" : "COMPLETED";
  await writeProgress(status);
  logger.info("channel icp backfill finished", { jobId, attempted, written, remaining, status });
}
