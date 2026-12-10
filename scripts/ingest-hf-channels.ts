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
 *
 * To run the same ingest as a tracked job (progress, cancel, dashboard card)
 * instead of a foreground script: `npm run ingest:hf`.
 */

import "../lib/load-env";
import { createCatalogClient } from "../lib/youtube/catalog-client";
import { prisma } from "../lib/db";
import { MAX_CREATOR_SUBSCRIBERS, MIN_CREATOR_SUBSCRIBERS } from "../lib/constants";
import { enrichHfCandidates, type HfIngestCounters } from "../lib/hf/enrich";
import { hfMaxPages, hfRunBudgetMs } from "../lib/hf/budget";
import { createCallPacer } from "../lib/jobs/harvest-pace";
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
/**
 * A foreground run has no job row to enforce a cap; the budget keeps it finite
 * and scales with `--target` (`HF_INGEST_MS_PER_CHANNEL`, capped at 12 hours).
 */
const MAX_RUN_MS_OVERRIDE = numberFromEnv("HF_INGEST_MAX_RUN_MS", 0);

async function main() {
  const target = positiveInt("--target", 5000);
  /* Scaled with the target: a fixed 900 pages stops a large run long before its
     channel count does. `--max-pages` still overrides it. */
  const maxPages = positiveInt("--max-pages", hfMaxPages(target));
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

  const startedAt = Date.now();
  let lastWrite = 0;

  const report = (live: HfIngestCounters) => {
    const now = Date.now();
    if (now - lastWrite < 5_000) return;
    lastWrite = now;
    const rate = live.checked > 0 ? Math.round(live.checked / ((now - startedAt) / 60_000)) : 0;
    console.log(
      `  … ${live.checked}/${sample.channels.length} browsed · ${live.kept} kept · ${live.duplicates} already stored · ` +
        `${live.outOfBand} out of band · ${live.noContact} no contact · ${live.errors} errors · ${rate}/min`,
    );
  };

  const { counters, stopped } = await enrichHfCandidates({
    candidates: sample.channels,
    existing,
    client,
    commentVideos: COMMENT_VIDEOS,
    concurrency: CONCURRENCY,
    maxRunMs: MAX_RUN_MS_OVERRIDE > 0 ? MAX_RUN_MS_OVERRIDE : hfRunBudgetMs(target),
    onProgress: report,
  });

  if (stopped === "quota") {
    console.error(
      "The daily YouTube quota is spent. Nothing more can be read today: run the rest tomorrow, or set INVIDIOUS_INSTANCE.",
    );
  } else if (stopped === "rate-limit") {
    console.error(
      "The catalog source is rate-limiting the run, even after retries. Lower HARVEST_CONCURRENCY or raise HARVEST_CALL_GAP_MS, then run again.",
    );
  } else if (stopped === "network") {
    console.error(
      "The catalog source stopped answering (timeouts or dropped connections). Check that the instance is up, then run again.",
    );
  } else if (stopped === "budget") {
    console.error("The run budget was reached; the remaining candidates were left for a later run.");
  }

  const minutes = Math.max(1, Math.round((Date.now() - startedAt) / 60_000));
  console.log(
    `Done in ${minutes} min · ${counters.kept} stored · ${counters.duplicates} already in the catalog · ` +
      `${counters.outOfBand} out of band · ${counters.noContact} no usable contact · ${counters.unreadable} unreadable · ${counters.errors} errors`,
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
