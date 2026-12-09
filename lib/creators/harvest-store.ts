import type { EmailDiscoveryOutcome } from "@/lib/email/discovery";
import { discardCreatorIfUnreachable } from "@/lib/creators/contact";
import { storableEmails } from "@/lib/creators/contact-probe";
import { saveDiscoveredChannel } from "@/lib/creators/store";
import { prisma } from "@/lib/db";
import { writeChannelDomain } from "@/lib/icp/channel-domain";
import { writeChannelIcpDetailed } from "@/lib/icp/channel-icp";
import { holdChannelIcp } from "@/lib/icp/icp-hold";
import { rememberCreatorEmbedding } from "@/lib/icp/vector-search";
import { fillMissingMatchCriteria } from "@/lib/jobs/import-criteria";
import { logger } from "@/lib/logger";
import { AVERAGE_VIEWS_METHOD } from "@/lib/youtube/metrics";
import type { CatalogClient, YouTubeChannel } from "@/lib/youtube/client";
import type { DiscoveredChannel } from "@/lib/youtube/discovery";

/**
 * Comment reads spent per harvested channel. Every read is one Invidious
 * request, and a slice can store a thousand channels: four keeps the language
 * signal without turning the run into a comment crawl. The request itself is
 * paced by the harvest's shared pacer (`HARVEST_CALL_GAP_MS`).
 */
const HARVEST_COMMENT_VIDEOS = 4;

/**
 * Store one harvested channel straight into the catalog.
 *
 * The ICP harvest used to write a CSV and queue an import that re-read it. This
 * is the same write, without the file: the channel is accepted here once its
 * contact is known, so nothing is created only to be deleted a moment later.
 */

export type HarvestedChannel = {
  channel: YouTubeChannel;
  /** What the public crawl found on the channel and its site. */
  outcome: EmailDiscoveryOutcome;
  /** Country of the search slice that surfaced it. */
  region: string | null;
  /** Taxonomy query the slice used. */
  keyword: string;
};

export type HarvestStoreResult = {
  creatorId: string | null;
  created: boolean;
  /** Set when the channel did not survive the catalog bar. */
  dropped: "no-usable-contact" | null;
};

export function channelUrlOf(channel: Pick<YouTubeChannel, "id" | "customUrl">): string {
  const handle = channel.customUrl?.replace(/^@/, "") ?? "";
  return handle
    ? `https://www.youtube.com/@${handle}`
    : `https://www.youtube.com/channel/${channel.id}`;
}

/** The shape `saveDiscoveredChannel` expects, built from a harvest result. */
export function discoveredFromHarvest(input: HarvestedChannel): DiscoveredChannel {
  const { channel, outcome } = input;
  return {
    ...channel,
    discoveryRegion: input.region,
    recentVideoPublishedAt: null,
    lastActiveAt: null,
    averageViews: null,
    averageViewsMethod: AVERAGE_VIEWS_METHOD,
    matchedKeywords: [input.keyword],
    matchedVideo: { title: null, url: null, views: null, publishedAt: null },
    relevanceScore: 0,
    instagramUrl: outcome.socials.instagram,
    twitterUrl: outcome.socials.twitter,
    tiktokUrl: outcome.socials.tiktok,
    officialWebsiteUrl: outcome.website.officialWebsiteUrl,
    websiteEvidence: outcome.website.websiteEvidence,
    descriptionEmails: storableEmails(outcome.emails),
  };
}

export async function storeHarvestedChannel(
  input: HarvestedChannel,
  client: CatalogClient,
  /** Comment reads for the language signal. `0` skips them — a bulk ingest reads faster without. */
  options?: { commentVideos?: number },
): Promise<HarvestStoreResult> {
  const discovered = discoveredFromHarvest(input);
  const saved = await saveDiscoveredChannel(discovered, { source: "YOUTUBE_SEARCH" });

  if (!saved.creator.channelIcp) {
    try {
      const { profile, generated } = await writeChannelIcpDetailed(discovered);
      if (!generated) {
        /* Parked, not described: the keyword fallback is not an audience, and a
           stored profile is what makes the channel proposable. */
        await holdChannelIcp(saved.creator.id);
      } else {
        const domain = await writeChannelDomain({
          id: discovered.id,
          title: discovered.title,
          description: discovered.description,
          keywords: discovered.keywords,
          channelIcp: profile,
        });
        await prisma.creator.update({
          where: { id: saved.creator.id },
          data: { channelIcp: profile, channelIcpHeldAt: null, ...(domain ? { channelDomain: domain } : {}) },
        });
      }
    } catch (error) {
      logger.error("harvest channel icp failed", {
        creatorId: saved.creator.id,
        message: error instanceof Error ? error.message : "unknown",
      });
    }
  }

  /* Same guard the CSV import ran after saving: no contact, and no site to read
     one from later. A site-backed channel stays — the crawl is the way back. */
  if (await discardCreatorIfUnreachable(saved.creator.id)) {
    return { creatorId: null, created: false, dropped: "no-usable-contact" };
  }

  try {
    await fillMissingMatchCriteria(client, saved.creator.id, discovered.id, null, {
      commentVideos: options?.commentVideos ?? HARVEST_COMMENT_VIDEOS,
    });
  } catch (error) {
    // Language and view stats can wait for matching; the channel itself is stored.
    logger.warn("harvest match criteria skipped", {
      creatorId: saved.creator.id,
      message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
    });
  }

  await rememberCreatorEmbedding(saved.creator.id).catch((error) => {
    logger.warn("harvest channel embedding skipped", {
      creatorId: saved.creator.id,
      message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
    });
  });

  return { creatorId: saved.creator.id, created: !saved.duplicate, dropped: null };
}
