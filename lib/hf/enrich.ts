/**
 * The enrich half of a Hugging Face ingest, shared by the CLI and the job.
 *
 * The dataset is the freshest source of *ids*; findmail stays the judge of the
 * channel. Each candidate is browsed through the catalog source, dropped when
 * it left the subscriber band or has no usable contact, and stored through
 * `storeHarvestedChannel` — the same writer the continuous harvest uses, so a
 * channel arrives with its ICP profile, domain, match criteria and embedding.
 *
 * What the caller decides:
 *   - `scripts/ingest-hf-channels.ts` prints the counters to the console;
 *   - `lib/jobs/hf-ingest.ts` writes them to the `ProcessingJob` row and honours
 *     cancellation between candidates.
 *
 * Every candidate that settles is reported on its own (`onCandidateDone`), with
 * the bucket it fell into. The job persists that verdict per channel, so a run
 * killed by a redeploy resumes instead of browsing the same rejections again.
 *
 * Nothing here reads `process.argv` or the database schema: it enriches a list
 * and returns what happened.
 */

import { MAX_CREATOR_SUBSCRIBERS, MIN_CREATOR_SUBSCRIBERS } from "@/lib/constants";
import { hasUsableContact, probeContact } from "@/lib/creators/contact-probe";
import { channelUrlOf, storeHarvestedChannel } from "@/lib/creators/harvest-store";
import type { EmailDiscoveryOutcome } from "@/lib/email/discovery";
import { mapPool } from "@/lib/icp/map-pool";
import type { HfChannel } from "@/lib/hf/sample";
import { logger } from "@/lib/logger";
import {
  matchesSubscriberRange,
  YouTubeApiError,
  type CatalogClient,
  type YouTubeChannel,
} from "@/lib/youtube/client";
import { isAutoTopicChannel } from "@/lib/youtube/discovery";

export type HfIngestCounters = {
  kept: number;
  duplicates: number;
  outOfBand: number;
  noContact: number;
  unreadable: number;
  errors: number;
  checked: number;
};

export type HfStopReason = "quota" | "rate-limit" | "budget" | "yielded" | null;

/** What settled one candidate. Persisted, so a resumed run does not redo it. */
export type HfCandidateOutcome = "kept" | "duplicate" | "outOfBand" | "noContact" | "unreadable" | "error";

export type EnrichHfInput = {
  candidates: HfChannel[];
  /** Channels already in the catalog, read once by the caller. */
  existing: Set<string>;
  client: CatalogClient;
  /** Comment reads per channel, for the spoken-language signal. 0 skips them. */
  commentVideos: number;
  /** Candidates crawled at once. */
  concurrency: number;
  /** Stop starting new candidates past this run age. */
  maxRunMs: number;
  /** Called before each candidate; throw to stop the whole batch (cancellation). */
  beforeCandidate?: () => Promise<void>;
  /**
   * Checked before each candidate. Returning true stops the batch cleanly and
   * reports `yielded` — the job uses it to step aside when the harvest takes the
   * catalog source back, without failing the run or losing what was stored.
   */
  shouldStop?: () => boolean | Promise<boolean>;
  /** Called after each candidate settles, with its index and its verdict. */
  onCandidateDone?: (index: number, outcome: HfCandidateOutcome) => void | Promise<void>;
  /** Called after each candidate. */
  onProgress?: (counters: HfIngestCounters) => void | Promise<void>;
};

export function emptyCounters(): HfIngestCounters {
  return { kept: 0, duplicates: 0, outOfBand: 0, noContact: 0, unreadable: 0, errors: 0, checked: 0 };
}

function isRetryable(error: unknown) {
  return error instanceof YouTubeApiError && error.code === "RETRYABLE";
}

export async function enrichHfCandidates(
  input: EnrichHfInput,
): Promise<{ counters: HfIngestCounters; stopped: HfStopReason }> {
  const live = emptyCounters();
  const startedAt = Date.now();
  let stopped: HfStopReason = null;

  /**
   * Returns the bucket this candidate fell into, or null when it was left
   * untouched for a later run (the batch stopped before reaching it). Null is
   * the signal the caller must not mark the channel as settled.
   */
  const ingest = async (candidate: HfChannel): Promise<HfCandidateOutcome | null> => {
    if (stopped) return null;
    if (Date.now() - startedAt > input.maxRunMs) {
      stopped = "budget";
      return null;
    }
    if (input.shouldStop && (await input.shouldStop())) {
      stopped = "yielded";
      return null;
    }
    await input.beforeCandidate?.();

    if (input.existing.has(candidate.channelId)) {
      live.duplicates += 1;
      live.checked += 1;
      await input.onProgress?.(live);
      return "duplicate";
    }

    let channel: YouTubeChannel | null = null;
    try {
      const [found] = await input.client.listChannels([candidate.channelId]);
      channel = found ?? null;
    } catch (error) {
      if (error instanceof YouTubeApiError && error.code === "QUOTA") {
        /* Every remaining channel would fail the same way: stop instead of
           walking into the wall for hours. */
        stopped = "quota";
        logger.warn("hf ingest quota reached", { channelId: candidate.channelId });
        return null;
      }
      if (isRetryable(error)) {
        /* One rate limit stops the batch: seven more workers would crawl into
           the same wall and fill the log with the same warning. */
        stopped = "rate-limit";
        logger.warn("hf ingest browse rate limited", { channelId: candidate.channelId });
        return null;
      }
      live.errors += 1;
      live.checked += 1;
      logger.warn("hf ingest browse failed", {
        channelId: candidate.channelId,
        message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
      });
      await input.onProgress?.(live);
      return "error";
    }

    if (!channel || isAutoTopicChannel(channel.title)) {
      live.unreadable += 1;
      live.checked += 1;
      await input.onProgress?.(live);
      return "unreadable";
    }

    /* The dataset's band is a snapshot. The count read now is the truth. */
    if (
      !matchesSubscriberRange(
        channel.subscriberVisibility,
        channel.subscriberCount,
        MIN_CREATOR_SUBSCRIBERS,
        MAX_CREATOR_SUBSCRIBERS,
      )
    ) {
      live.outOfBand += 1;
      live.checked += 1;
      await input.onProgress?.(live);
      return "outOfBand";
    }

    /* Invidious alone does not give the declared country unless asked; the
       dataset's value is YouTube's own, so it fills the gap. */
    channel.country = channel.country ?? (candidate.country || null);

    let outcome: EmailDiscoveryOutcome | null = null;
    try {
      outcome = await probeContact({
        description: channel.description || null,
        channelUrl: channelUrlOf(channel),
        existingWebsite: candidate.links.website || null,
      });
    } catch (error) {
      logger.warn("hf ingest contact probe failed", {
        channelId: candidate.channelId,
        message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
      });
    }

    /* A link the creator declared on the channel is a contact the crawl may
       miss (a parked site, a region-locked page). Fold it in before judging. */
    if (outcome) {
      outcome.socials.instagram ||= candidate.links.instagram || null;
      outcome.socials.twitter ||= candidate.links.twitter || null;
      outcome.socials.tiktok ||= candidate.links.tiktok || null;
    }

    if (!outcome || !hasUsableContact(outcome)) {
      live.noContact += 1;
      live.checked += 1;
      await input.onProgress?.(live);
      return "noContact";
    }

    let settled: HfCandidateOutcome = "kept";
    try {
      const stored = await storeHarvestedChannel(
        { channel, outcome, region: candidate.country || null, keyword: "hf-channel-dataset" },
        input.client,
        { commentVideos: input.commentVideos },
      );
      if (stored.dropped || !stored.creatorId) {
        live.noContact += 1;
        settled = "noContact";
      } else {
        live.kept += 1;
      }
    } catch (error) {
      live.errors += 1;
      settled = "error";
      logger.warn("hf ingest store failed", {
        channelId: candidate.channelId,
        message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
      });
    }
    live.checked += 1;
    await input.onProgress?.(live);
    return settled;
  };

  await mapPool(input.candidates, input.concurrency, async (candidate, index) => {
    const outcome = await ingest(candidate);
    if (outcome) await input.onCandidateDone?.(index, outcome);
  });

  return { counters: live, stopped };
}
