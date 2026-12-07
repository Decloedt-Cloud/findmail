/**
 * Fill the findmail catalog straight from a public Hugging Face dataset.
 *
 *   npx tsx scripts/ingest-hf-channels.ts --target=5000
 *   npx tsx scripts/ingest-hf-channels.ts --target=200 --dry-run
 *   npx tsx scripts/ingest-hf-channels.ts --target=5000 --countries=FR,BE,MA
 *
 * This is the path that has no file in it. It reads channel ids from the
 * dataset, then stores each one through `storeHarvestedChannel` — the same
 * writer the continuous harvest uses — so a channel arrives in the catalog the
 * way a harvested one does: contact first, ICP and domain, match criteria,
 * embedding. Nothing is created only to be deleted a moment later, and no CSV
 * or import job sits between the dataset and the table.
 *
 * Why this beats Import → CSV:
 *
 *   - the contact gate runs *before* the write, like the harvest, instead of
 *     saving then discarding an unreachable channel;
 *   - the dataset already carries the country, so the About read is skipped
 *     (`--verify-country` puts it back);
 *   - the links the creator declared are passed to the crawl as the candidate
 *     website, so a channel with a real site needs no discovery pass.
 *
 * The dataset is the freshest source of *ids*; findmail stays the judge of the
 * channel. Subscribers, activity and reachability are re-read here, so a row
 * that moved out of the band since the last scrape is dropped rather than
 * stored on the dataset's word.
 *
 * Needs `DATABASE_URL`, plus whichever catalog source Settings chose: an
 * Invidious instance (no YouTube quota) or a `YOUTUBE_API_KEY` (a browse costs
 * 1 unit, and 5,000 channels would exhaust a default 10,000-unit day — set
 * `YOUTUBE_DAILY_QUOTA`, or run it over a few days).
 */

import "../lib/load-env";
import { channelUrlOf, storeHarvestedChannel } from "../lib/creators/harvest-store";
import { hasUsableContact, probeContact } from "../lib/creators/contact-probe";
import { prisma } from "../lib/db";
import { MAX_CREATOR_SUBSCRIBERS, MIN_CREATOR_SUBSCRIBERS } from "../lib/constants";
import { mapPool } from "../lib/icp/map-pool";
import { createCallPacer } from "../lib/jobs/harvest-pace";
import { logger } from "../lib/logger";
import { matchesSubscriberRange, YouTubeApiError, type YouTubeChannel } from "../lib/youtube/client";
import { createCatalogClient } from "../lib/youtube/catalog-client";
import { isAutoTopicChannel } from "../lib/youtube/discovery";
import { catalogAvailability } from "../lib/youtube/catalog-source";
import { HF_DATASET, argValue, hasFlag, positiveInt, reportSample, sampleHfChannels } from "./hf-channels";

function numberFromEnv(name: string, fallback: number) {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

/** Same rate the continuous harvest runs at (`HARVEST_CALL_GAP_MS`). */
const CALL_GAP_MS = numberFromEnv("HARVEST_CALL_GAP_MS", 250);
/** Rows crawled at once. Raise only if the log shows no 429 / 503. */
const CONCURRENCY = numberFromEnv("HARVEST_CONCURRENCY", 8);
/** Comment reads per channel, for the spoken-language signal. Zero keeps the run fast. */
const COMMENT_VIDEOS = numberFromEnv("INGEST_COMMENT_VIDEOS", 0);

type Counters = {
  kept: number;
  duplicates: number;
  outOfBand: number;
  noContact: number;
  unreadable: number;
  errors: number;
  checked: number;
};

function isRetryable(error: unknown) {
  return error instanceof YouTubeApiError && error.code === "RETRYABLE";
}

async function main() {
  const target = positiveInt("--target", 5000);
  const maxPages = positiveInt("--max-pages", 900);
  const countries = argValue("--countries")?.split(",");
  const dryRun = hasFlag("--dry-run");
  const verifyCountry = hasFlag("--verify-country");

  const availability = catalogAvailability();
  if (!availability.invidious && !availability.youtube) {
    throw new Error(
      "No catalog source is configured. Set INVIDIOUS_INSTANCE (preferred: no YouTube quota) or YOUTUBE_API_KEY in .env.",
    );
  }
  const source = availability.invidious ? "invidious" : "youtube-data-api";

  console.log(`Source: ${HF_DATASET} · target ${target}`);
  console.log(
    `Band ${MIN_CREATOR_SUBSCRIBERS}–${MAX_CREATOR_SUBSCRIBERS} subscribers · ${countries?.length ?? "all"} markets · reading through ${source}`,
  );
  if (source === "youtube-data-api") {
    console.warn(
      "The YouTube Data API spends 1 unit per channel browse. A default 10,000-unit day is about 5,000 channels, held back by the other reads each channel needs; run in batches across days, or set INVIDIOUS_INSTANCE.",
    );
  }
  const sample = await sampleHfChannels({
    target,
    maxPages,
    markets: countries,
    onProgress: (state) => {
      console.log(`  … ${state.pages} pages · ${state.scanned} rows scanned · ${state.kept}/${target} ids`);
    },
  });
  reportSample(sample);
  if (sample.fatal && sample.channels.length === 0) process.exit(1);

  if (dryRun) {
    console.log("Dry run: nothing written.");
    return;
  }

  /* The About read costs one or two requests per channel. The dataset already
     carries YouTube's own country, so it is only re-read on request. */
  const client = await createCatalogClient(createCallPacer(fetch, CALL_GAP_MS), {
    readCountry: verifyCountry,
  });

  const existing = new Set(
    (
      await prisma.creator.findMany({
        select: { youtubeChannelId: true },
        where: { youtubeChannelId: { in: sample.channels.map((channel) => channel.channelId) } },
      })
    ).map((row) => row.youtubeChannelId),
  );

  const live: Counters = {
    kept: 0,
    duplicates: 0,
    outOfBand: 0,
    noContact: 0,
    unreadable: 0,
    errors: 0,
    checked: 0,
  };
  let stop = false;
  let lastWrite = 0;
  const startedAt = Date.now();

  const report = async (force = false) => {
    const now = Date.now();
    if (!force && now - lastWrite < 5_000) return;
    lastWrite = now;
    const rate = live.checked > 0 ? Math.round(live.checked / ((now - startedAt) / 60_000)) : 0;
    console.log(
      `  … ${live.checked}/${sample.channels.length} browsed · ${live.kept} kept · ${live.duplicates} already stored · ` +
        `${live.outOfBand} out of band · ${live.noContact} no contact · ${live.errors} errors · ${rate}/min`,
    );
  };

  const ingest = async (candidate: (typeof sample.channels)[number]) => {
    if (stop) return;
    if (existing.has(candidate.channelId)) {
      live.duplicates += 1;
      live.checked += 1;
      await report();
      return;
    }

    let channel: YouTubeChannel | null = null;
    try {
      const [found] = await client.listChannels([candidate.channelId]);
      channel = found ?? null;
    } catch (error) {
      if (error instanceof YouTubeApiError && error.code === "QUOTA") {
        /* Every remaining channel would fail the same way: stop instead of
           walking into the wall for hours. */
        stop = true;
        console.error(
          "The daily YouTube quota is spent. Nothing more can be read today: run the rest tomorrow, or set INVIDIOUS_INSTANCE.",
        );
        return;
      }
      if (isRetryable(error)) {
        /* One rate limit stops the batch: seven more workers would crawl into
           the same wall and fill the log with the same warning. */
        stop = true;
        logger.warn("ingest browse rate limited", { channelId: candidate.channelId });
        console.error(
          "The catalog source is rate-limiting the run. Lower HARVEST_CONCURRENCY or raise HARVEST_CALL_GAP_MS, then run again.",
        );
        return;
      }
      live.errors += 1;
      live.checked += 1;
      logger.warn("ingest browse failed", {
        channelId: candidate.channelId,
        message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
      });
      await report();
      return;
    }

    if (!channel || isAutoTopicChannel(channel.title)) {
      live.unreadable += 1;
      live.checked += 1;
      await report();
      return;
    }

    /* The dataset's band is a snapshot. The count read now is the truth. */
    if (!matchesSubscriberRange(channel.subscriberVisibility, channel.subscriberCount, MIN_CREATOR_SUBSCRIBERS, MAX_CREATOR_SUBSCRIBERS)) {
      live.outOfBand += 1;
      live.checked += 1;
      await report();
      return;
    }

    /* Invidious alone does not give the declared country unless asked; the
       dataset's value is YouTube's own, so it fills the gap. */
    channel.country = channel.country ?? (candidate.country || null);

    let outcome = null;
    try {
      outcome = await probeContact({
        description: channel.description || null,
        channelUrl: channelUrlOf(channel),
        existingWebsite: candidate.links.website || null,
      });
    } catch (error) {
      logger.warn("ingest contact probe failed", {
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
      await report();
      return;
    }

    try {
      const stored = await storeHarvestedChannel(
        { channel, outcome, region: candidate.country || null, keyword: "hf-channel-dataset" },
        client,
        { commentVideos: COMMENT_VIDEOS },
      );
      if (stored.dropped || !stored.creatorId) live.noContact += 1;
      else live.kept += 1;
    } catch (error) {
      live.errors += 1;
      logger.warn("ingest store failed", {
        channelId: candidate.channelId,
        message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
      });
    }
    live.checked += 1;
    await report();
  };

  await mapPool(sample.channels, CONCURRENCY, async (candidate) => {
    await ingest(candidate);
  });
  await report(true);

  const minutes = Math.max(1, Math.round((Date.now() - startedAt) / 60_000));
  console.log(
    `Done in ${minutes} min · ${live.kept} stored · ${live.duplicates} already in the catalog · ` +
      `${live.outOfBand} out of band · ${live.noContact} no usable contact · ${live.unreadable} unreadable · ${live.errors} errors`,
  );
  console.log(
    `Comment reads: ${COMMENT_VIDEOS} per channel. Raise INGEST_COMMENT_VIDEOS for a stronger language signal at the cost of requests.`,
  );
  await prisma.$disconnect();
}

main().catch(async (error) => {
  console.error(error instanceof Error ? error.message : error);
  await prisma.$disconnect().catch(() => undefined);
  process.exit(1);
});
