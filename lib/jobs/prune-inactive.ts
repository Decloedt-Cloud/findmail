import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { pushSample, type PayloadSample } from "@/lib/jobs/item-outcome";
import { isCancelled, markRunning } from "@/lib/jobs/progress";
import { enqueueProcessingJob } from "@/lib/jobs/queue";
import { readUploadsFeed } from "@/lib/youtube/feed";
import { activityRecheckBefore } from "@/lib/youtube/qualify";

const BATCH = 50;
const RESUME_WINDOW_MS = 20 * 60 * 60 * 1000;

type PrunePayload = { cursor?: string | null; samples?: PayloadSample[] };

function readCursor(payload: unknown) {
  if (!payload || typeof payload !== "object") return null;
  const cursor = (payload as PrunePayload).cursor;
  return typeof cursor === "string" && cursor.length > 0 ? cursor : null;
}

export async function ensurePruneInactiveJob() {
  const active = await prisma.processingJob.findFirst({
    where: { type: "PRUNE_INACTIVE_CHANNELS", status: { in: ["QUEUED", "RUNNING"] } },
    select: { id: true },
  });
  if (active) return active.id;

  const latest = await prisma.processingJob.findFirst({
    where: { type: "PRUNE_INACTIVE_CHANNELS", status: { in: ["COMPLETED", "PARTIALLY_COMPLETED"] } },
    orderBy: { completedAt: "desc" },
    select: { id: true, status: true, completedAt: true },
  });
  if (latest?.status === "PARTIALLY_COMPLETED") {
    await prisma.processingJob.update({
      where: { id: latest.id },
      data: { status: "QUEUED", completedAt: null, cancelRequested: false },
    });
    await enqueueProcessingJob(latest.id);
    return latest.id;
  }
  if (latest?.status === "COMPLETED" && latest.completedAt && Date.now() - latest.completedAt.getTime() < RESUME_WINDOW_MS) {
    return latest.id;
  }

  const job = await prisma.processingJob.create({
    data: {
      type: "PRUNE_INACTIVE_CHANNELS",
      name: "Remove inactive YouTube channels",
      payload: { cursor: null },
    },
  });
  await enqueueProcessingJob(job.id);
  return job.id;
}

export async function runPruneInactiveChannels(jobId: string) {
  const job = await prisma.processingJob.findUnique({ where: { id: jobId } });
  if (!job) throw new Error("Prune job is missing");
  if (!(await markRunning(jobId))) return;

  const dueBefore = activityRecheckBefore();
  const due = {
    OR: [{ lastActiveAt: null }, { lastActiveAt: { lt: dueBefore } }],
  };
  let cursor = readCursor(job.payload);
  let processed = job.processedRecords;
  const removed = job.successCount;
  let skipped = job.failureCount;
  const samples: PayloadSample[] = Array.isArray((job.payload as PrunePayload | null)?.samples)
    ? [...((job.payload as PrunePayload).samples as PayloadSample[])]
    : [];
  const remaining = await prisma.creator.count({
    where: cursor ? { AND: [{ id: { gt: cursor } }, due] } : due,
  });
  const total = processed + remaining;
  let rateLimited = false;

  const writeProgress = async (extra?: {
    status?: "FAILED" | "PARTIALLY_COMPLETED" | "COMPLETED" | "CANCELLED";
    errorSummary?: string | null;
    progress?: number;
  }) => {
    await prisma.processingJob.update({
      where: { id: jobId },
      data: {
        payload: { cursor, samples },
        processedRecords: processed,
        successCount: removed,
        failureCount: skipped,
        totalRecords: total,
        ...(extra?.status
          ? {
              status: extra.status,
              ...(extra.errorSummary !== undefined ? { errorSummary: extra.errorSummary } : {}),
              ...(extra.progress !== undefined ? { progress: extra.progress } : {}),
              completedAt: new Date(),
            }
          : {
              progress: total === 0 ? 100 : Math.min(99, Math.round((processed / total) * 100)),
            }),
      },
    });
  };

  try {
    while (!rateLimited) {
      if (await isCancelled(jobId)) break;
      const creators = await prisma.creator.findMany({
        where: cursor ? { AND: [{ id: { gt: cursor } }, due] } : due,
        orderBy: { id: "asc" },
        take: BATCH,
        select: { id: true, youtubeChannelId: true, channelName: true },
      });
      if (creators.length === 0) break;

      for (const creator of creators) {
        if (await isCancelled(jobId)) break;
        const activity = await readUploadsFeed(creator.youtubeChannelId);
        if (activity.kind === "rate-limited") {
          rateLimited = true;
          break;
        }
        if (activity.kind === "unavailable") {
          skipped += 1;
          pushSample(samples, {
            subject: creator.channelName || creator.youtubeChannelId,
            outcome: "Feed unavailable",
            reason: "YouTube uploads feed was unavailable. Channel left in the catalog — this sweep does not delete creators.",
          });
          logger.warn("uploads feed skipped", { creatorId: creator.id, channelId: creator.youtubeChannelId });
        } else if (activity.kind === "active") {
          const published = new Date(activity.publishedAt);
          if (!Number.isNaN(published.getTime())) {
            await prisma.creator.update({
              where: { id: creator.id },
              data: { lastActiveAt: published, recentVideoPublishedAt: published, lastMetadataSyncAt: new Date() },
            });
          }
        }
        // Inactive / missing feeds are kept on purpose — this sweep never deletes creators.
        processed += 1;
        cursor = creator.id;
      }

      await writeProgress();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Inactive channel sweep failed.";
    logger.error("inactive channel sweep failed", { jobId, message });
    await writeProgress({ status: "FAILED", errorSummary: message.slice(0, 800) });
    throw error;
  }

  if (rateLimited) {
    logger.warn("inactive channel sweep paused", { jobId, processed, removed });
    await writeProgress({
      status: "PARTIALLY_COMPLETED",
      errorSummary: "YouTube asked us to slow down. The sweep continues on the next run.",
    });
    return;
  }

  const cancelled = await isCancelled(jobId);
  await writeProgress({
    status: cancelled ? "CANCELLED" : "COMPLETED",
    errorSummary: null,
    progress: cancelled ? undefined : 100,
  });
  logger.info("inactive channel sweep finished", { jobId, processed, removed, cancelled });
}
