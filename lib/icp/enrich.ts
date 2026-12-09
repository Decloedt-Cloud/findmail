/**
 * The enrichment that follows the linking.
 *
 * The channels are already linked when this runs, so the search itself has
 * nothing left to decide: this is one network call per channel — writing an
 * audience profile, crawling a site for a contact. Run one after the other it
 * dominated the whole wait (a twenty-channel batch reached ten minutes), while
 * the same batch served from the catalog finished in seconds. Items now run in a
 * small pool, still bounded by the run's own clock, and the count Wayo shows is
 * published as it grows instead of only at the end.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { USABLE_CONTACT } from "@/lib/creators/contact";
import { writeChannelDomain } from "@/lib/icp/channel-domain";
import { writeChannelIcpDetailed } from "@/lib/icp/channel-icp";
import { discoverPublicEmail } from "@/lib/icp/public-email";
import { mapPool } from "@/lib/icp/map-pool";
import { holdChannelIcp } from "@/lib/icp/icp-hold";
import { upsertMatchedChannel } from "@/lib/icp/store";
import type { YouTubeChannel } from "@/lib/youtube/client";

/** Items in flight. Each is a network call, so this bounds the load as much as the wait. */
const ENRICH_CONCURRENCY = 4;

/** One count write per this many settled items: enough to move, rare enough to stay free. */
const PROGRESS_EVERY = 8;

/** A match Wayo can already propose: an audience profile and a usable contact. */
const PROPOSABLE: Prisma.CreatorWhereInput = {
  channelIcp: { not: Prisma.DbNull },
  AND: [USABLE_CONTACT],
};

/** Where this run sits in the progress bar while its enrichment runs. */
export type ProgressShare = {
  /** Value before this step starts, 0–1. */
  from: number;
  /** Value once it is done, 0–1. */
  to: number;
};

/**
 * Publishes the number of proposable matches while the run is still going, so a
 * search that takes a couple of minutes shows a count that climbs instead of a
 * screen frozen on zero. Never moves backwards.
 */
export function createEnrichmentReporter(brandIcpId: string, processingJobId: string) {
  let published = -1;
  return async function report(fraction: number) {
    const share = Math.min(1, Math.max(0, fraction));
    if (share <= published) return;
    published = share;
    const found = await prisma.icpChannelMatch.count({
      where: { brandIcpId, creator: PROPOSABLE },
    });
    await prisma.brandIcp.updateMany({
      where: { id: brandIcpId, processingJobId },
      data: { matchedChannelCount: found },
    });
    await prisma.processingJob.updateMany({
      where: { id: processingJobId, status: "RUNNING" },
      data: { progress: Math.min(95, 60 + Math.round(share * 35)) },
    });
  };
}

type EnrichmentInput = {
  brandIcpId: string;
  processingJobId: string;
  /** The run's own deadline. What is left over is written by a later run. */
  deadlineAt?: number;
  progress: ProgressShare;
};

export async function attachPublicEmails(input: EnrichmentInput & { report: (fraction: number) => Promise<void> }) {
  const pending = await prisma.creator.findMany({
    where: {
      // A stored channel already has an email or a social profile. Do not crawl it again.
      emailSearchStatus: { in: ["NOT_SEARCHED", "NOT_FOUND"] },
      icpChannels: { some: { brandIcpId: input.brandIcpId } },
      NOT: USABLE_CONTACT,
    },
    select: { id: true },
  });
  if (pending.length === 0) return;
  const span = input.progress.to - input.progress.from;
  let stopped = false;
  let settled = 0;
  await mapPool(pending, ENRICH_CONCURRENCY, async (creator) => {
    if (stopped) return;
    if (input.deadlineAt != null && Date.now() >= input.deadlineAt) {
      stopped = true;
      logger.info("public email crawl stopped", {
        brandIcpId: input.brandIcpId,
        pending: pending.length,
        budget: "run",
      });
      return;
    }
    try {
      await prisma.creator.update({
        where: { id: creator.id },
        data: { emailSearchStatus: "NOT_SEARCHED" },
      });
      await discoverPublicEmail(creator.id);
    } catch (error) {
      logger.error("icp public email failed", {
        creatorId: creator.id,
        message: error instanceof Error ? error.message : "unknown",
      });
    }
    settled += 1;
    if (settled % PROGRESS_EVERY === 0 || settled === pending.length) {
      await input.report(input.progress.from + (settled / pending.length) * span);
    }
  });
}

export async function writeMissingChannelIcps(
  input: EnrichmentInput & { report: (fraction: number) => Promise<void>; youtubeChannels: YouTubeChannel[] },
) {
  const byYoutube = new Map(input.youtubeChannels.map((channel) => [channel.id, channel]));
  const missing = await prisma.creator.findMany({
    where: {
      channelIcp: { equals: Prisma.DbNull },
      icpChannels: { some: { brandIcpId: input.brandIcpId } },
    },
    select: {
      id: true,
      youtubeChannelId: true,
      channelName: true,
      description: true,
      keywords: true,
      country: true,
    },
  });
  if (missing.length === 0) return;
  const span = input.progress.to - input.progress.from;
  let stopped = false;
  let settled = 0;
  await mapPool(missing, ENRICH_CONCURRENCY, async (creator) => {
    if (stopped) return;
    /* One model call per channel with no profile. The channels are already
       linked, so anything left over waits for the next search. */
    if (input.deadlineAt != null && Date.now() >= input.deadlineAt) {
      stopped = true;
      logger.info("channel icp writing stopped", {
        brandIcpId: input.brandIcpId,
        queued: missing.length,
        budget: "run",
      });
      return;
    }
    const youtube = byYoutube.get(creator.youtubeChannelId);
    const source = youtube
      ? {
          id: youtube.id,
          title: youtube.title,
          description: youtube.description,
          keywords: youtube.keywords,
          country: youtube.country,
        }
      : {
          id: creator.youtubeChannelId,
          title: creator.channelName,
          description: creator.description || "",
          keywords: creator.keywords,
          country: creator.country,
        };
    try {
      const { profile, generated } = await writeChannelIcpDetailed(source);
      if (!generated) {
        /* Nobody described this audience: the reply was missing or unreadable. A
           stored profile would make the channel proposable on invented evidence,
           so it is parked and the next run retries it. The links stay — they are
           reused as soon as a real profile exists. */
        await holdChannelIcp(creator.id);
      } else {
        const domain = await writeChannelDomain({ ...source, channelIcp: profile });
        await prisma.creator.update({
          where: { id: creator.id },
          data: {
            channelIcp: profile,
            /* Cleared on success: the row is described now, so nothing about it is
               waiting for a retry. */
            channelIcpHeldAt: null,
            ...(domain ? { channelDomain: domain } : {}),
          },
        });
        const { rememberCreatorEmbedding } = await import("@/lib/icp/vector-search");
        await rememberCreatorEmbedding(creator.id).catch((error) => {
          logger.warn("channel embedding skipped", {
            creatorId: creator.id,
            message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
          });
        });
      }
    } catch (error) {
      logger.error("channel icp failed", {
        creatorId: creator.id,
        message: error instanceof Error ? error.message : "unknown",
      });
    }
    settled += 1;
    if (settled % PROGRESS_EVERY === 0 || settled === missing.length) {
      await input.report(input.progress.from + (settled / missing.length) * span);
    }
  });
}

/**
 * Stores the in-band channels a run never read, so the catalog keeps what the
 * search already paid for. They carry no profile and no publication date yet:
 * `runChannelIcpBackfill` writes the first, the daily language backfill the
 * second. Both are what catalog reuse asks for before it can answer.
 */
export async function storeSurplusChannels(channels: YouTubeChannel[]): Promise<number> {
  if (channels.length === 0) return 0;
  let stored = 0;
  await mapPool(channels, ENRICH_CONCURRENCY, async (channel) => {
    try {
      await upsertMatchedChannel(channel, null, null, null, null, false, null, []);
      stored += 1;
    } catch (error) {
      logger.warn("surplus channel skipped", {
        channelId: channel.id,
        message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
      });
    }
  });
  return stored;
}
