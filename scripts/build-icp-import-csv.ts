/**
 * Build a findmail import CSV of YouTube channels in the ICP band (PUBLIC 5k–1M).
 *
 * Prefers Invidious when INVIDIOUS_INSTANCE is set (no YouTube Data API quota).
 *
 * Usage (on the findmail server, with the real DATABASE_URL — no --no-db):
 *   npm run csv:icp-import -- --source invidious
 *
 * On Docker Compose hosts, run inside the web container so DATABASE_URL (postgres:5432)
 * resolves and the CSV lands on the shared findmail-data volume:
 *   docker compose exec -T web npm run csv:icp-import -- --source invidious
 *
 * Hourly cron:
 *   0 * * * * cd /var/www/findmail && flock -n /tmp/findmail-icp-csv.lock \
 *     docker compose exec -T web npm run csv:icp-import -- --source invidious \
 *     >> /var/log/findmail-icp-csv.log 2>&1
 *
 * Default output: data/staged-imports/icp-import.csv. After a non-empty write the script
 * queues IMPORT_CHANNELS (SKIP duplicates). The worker imports, then deletes the CSV.
 * Pass --no-import to only stage the file for the Import CSV UI.
 *
 * On Invidious 429/500 the script skips that channel and keeps going, flushing the CSV
 * every 25 kept rows so a late crash still leaves a usable file.
 */
import "../lib/load-env";
import { existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from "fs";
import path from "path";
import { toCsv } from "../lib/csv";
import { DISCOVERY_DOMAINS } from "../lib/discovery-catalog";
import { ICP_MAX_SUBSCRIBERS, ICP_MIN_SUBSCRIBERS } from "../lib/icp/audience";
import { paths } from "../lib/paths";
import {
  createYouTubeClient,
  matchesSubscriberRange,
  type CatalogClient,
  type YouTubeChannel,
} from "../lib/youtube/client";
import { createInvidiousClient, invidiousInstance } from "../lib/youtube/invidious";

const DEFAULT_OUT = path.join(paths.stagedImports, "icp-import.csv");
const LOCK_PATH = path.join(paths.stagedImports, ".icp-import.lock");
/** Drop a lock left by a crashed process after this age. */
const STALE_LOCK_MS = 6 * 60 * 60 * 1000;

/** One YouTube search phrase per taxonomy path (`lib/discovery-catalog.ts`). */
const TAXONOMY_QUERIES = DISCOVERY_DOMAINS.map((domain) => domain.query);

const YOUTUBE_GAP_MS = 400;
/** Pause between Invidious calls — 1500ms to stay under public-instance rate limits. */
const INVIDIOUS_GAP_MS = 1500;
const FLUSH_EVERY = 25;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function argValues(flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < process.argv.length; i += 1) {
    if (process.argv[i] === flag && process.argv[i + 1]) out.push(process.argv[++i]!);
  }
  return out;
}

function argValue(flag: string, fallback: string): string {
  const values = argValues(flag);
  return values[values.length - 1] ?? fallback;
}

function hasFlag(flag: string) {
  return process.argv.includes(flag);
}

async function loadExistingIds(skipDb: boolean): Promise<Set<string>> {
  if (skipDb || hasFlag("--include-existing")) return new Set();
  const { prisma } = await import("../lib/db");
  try {
    const rows = await prisma.creator.findMany({ select: { youtubeChannelId: true } });
    return new Set(rows.map((row) => row.youtubeChannelId));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not read the creator catalog (needed to skip channels already stored). ${message} ` +
        `If findmail runs in Docker, use: docker compose exec -T web npm run csv:icp-import -- --source invidious`,
    );
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

function resolveClient(): { client: CatalogClient; label: string; invidious: boolean } {
  const source = argValue("--source", "auto").toLowerCase();
  const origin = invidiousInstance(process.env.INVIDIOUS_INSTANCE);

  if (source === "invidious" || (source === "auto" && origin)) {
    if (!origin) {
      throw new Error("INVIDIOUS_INSTANCE is missing or invalid. Set it in .env.");
    }
    return {
      client: createInvidiousClient(origin, fetch, undefined, { readCountry: false }),
      label: `invidious:${origin}`,
      invidious: true,
    };
  }

  return {
    client: createYouTubeClient(fetch),
    label: "youtube-data-api",
    invidious: false,
  };
}

function channelRow(channel: YouTubeChannel): unknown[] {
  const handle = channel.customUrl?.replace(/^@/, "") || "";
  const channelUrl = handle
    ? `https://www.youtube.com/@${handle}`
    : `https://www.youtube.com/channel/${channel.id}`;
  return [
    channel.id,
    channel.title,
    channelUrl,
    channel.country ?? "",
    channel.subscriberCount ?? "",
  ];
}

function writeCsv(outPath: string, rows: unknown[][]) {
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(
    outPath,
    toCsv(["channel_id", "channel_name", "channel_url", "country", "subscriber_count"], rows),
    "utf8",
  );
}

/** Process-local lock so two builds (cron + manual, or missing flock) do not race. */
function acquireBuildLock(): (() => void) | null {
  mkdirSync(paths.stagedImports, { recursive: true });
  if (existsSync(LOCK_PATH)) {
    try {
      const age = Date.now() - statSync(LOCK_PATH).mtimeMs;
      if (age < STALE_LOCK_MS) return null;
      unlinkSync(LOCK_PATH);
    } catch {
      return null;
    }
  }
  try {
    writeFileSync(LOCK_PATH, `${process.pid}\n${new Date().toISOString()}\n`, { flag: "wx" });
  } catch {
    return null;
  }
  return () => {
    try {
      unlinkSync(LOCK_PATH);
    } catch {
      // already gone
    }
  };
}

async function main() {
  const releaseLock = acquireBuildLock();
  if (!releaseLock) {
    console.error("Another ICP CSV build is already running. Exiting.");
    process.exitCode = 0;
    return;
  }

  try {
    await runBuild();
  } finally {
    releaseLock();
  }
}

async function runBuild() {
  const queries = argValues("--query");
  const useTaxonomy = queries.length === 0;
  const searchQueries = useTaxonomy ? TAXONOMY_QUERIES : queries;
  const region = argValue("--region", "").toUpperCase() || undefined;
  const defaultPages = useTaxonomy ? "1" : "2";
  const pages = Math.max(1, Math.min(10, Number(argValue("--pages", defaultPages)) || Number(defaultPages)));
  const outPath = path.resolve(argValue("--out", DEFAULT_OUT));
  const existing = await loadExistingIds(hasFlag("--no-db"));
  const { client, label, invidious } = resolveClient();
  const gapMs = invidious ? INVIDIOUS_GAP_MS : YOUTUBE_GAP_MS;

  console.log(`Source: ${label}`);
  console.log(
    useTaxonomy
      ? `Taxonomy: all ${DISCOVERY_DOMAINS.length} findmail domains`
      : `Custom queries: ${searchQueries.length}`,
  );
  console.log(`Pages/query: ${pages} · region: ${region ?? "(any)"} · gap: ${gapMs}ms`);
  if (useTaxonomy) {
    for (const domain of DISCOVERY_DOMAINS) {
      console.log(`  · ${domain.id} → "${domain.query}"`);
    }
  }

  const candidateIds = new Set<string>();
  for (const query of searchQueries) {
    let pageToken: string | undefined;
    for (let page = 0; page < pages; page += 1) {
      try {
        const result = await client.search({
          query,
          type: "channel",
          regionCode: region,
          maxResults: 50,
          pageToken,
          order: "relevance",
        });
        for (const item of result.items) {
          if (existing.has(item.channelId)) continue;
          candidateIds.add(item.channelId);
        }
        pageToken = result.nextPageToken;
      } catch (error) {
        console.warn(
          `search "${query}" page ${page + 1} failed — skipping.`,
          error instanceof Error ? error.message : error,
        );
        break;
      }
      await sleep(gapMs);
      if (!pageToken) break;
    }
    console.log(`search "${query}" → ${candidateIds.size} unique candidates so far`);
  }

  const ids = [...candidateIds];
  const rows: unknown[][] = [];
  const seen = new Set<string>();
  let failed = 0;
  let outOfBand = 0;
  let lastFlush = 0;
  let lastProgressLogMs = 0;
  let progressDirty = false;
  const enrichStarted = Date.now();
  /** Non-TTY (cron / `docker compose exec -T`): print a new line at most this often. */
  const PROGRESS_LOG_MS = 2_000;
  const liveTty = Boolean(process.stdout.isTTY);

  console.log(
    `Enriching ${ids.length} candidates (PUBLIC ${ICP_MIN_SUBSCRIBERS.toLocaleString()}–${ICP_MAX_SUBSCRIBERS.toLocaleString()})…`,
  );
  console.log(
    liveTty
      ? "Live progress on one line (updates after each lookup)."
      : "Progress line every ~2s (no TTY — e.g. docker -T / cron). Drop -T for a live updating line.",
  );

  const formatProgress = (done: number) => {
    const pct = ids.length === 0 ? 100 : Math.min(100, Math.round((done / ids.length) * 100));
    const elapsedMs = Date.now() - enrichStarted;
    const perItem = done > 0 ? elapsedMs / done : 0;
    const etaMs = perItem > 0 ? (ids.length - done) * perItem : 0;
    const eta =
      etaMs <= 0
        ? "—"
        : etaMs < 60_000
          ? `~${Math.max(1, Math.round(etaMs / 1000))}s left`
          : `~${(etaMs / 60_000).toFixed(1)}m left`;
    return `enrich ${done}/${ids.length} (${pct}%) · in CSV: ${rows.length} · out of band: ${outOfBand} · errors: ${failed} · ${eta}`;
  };

  const logProgress = (done: number, force = false) => {
    const now = Date.now();
    const line = formatProgress(done);
    if (liveTty) {
      process.stdout.write(`\r${line.padEnd(110)}`);
      progressDirty = true;
      if (force || done >= ids.length) {
        process.stdout.write("\n");
        progressDirty = false;
      }
      return;
    }
    if (!force && now - lastProgressLogMs < PROGRESS_LOG_MS && done < ids.length) return;
    lastProgressLogMs = now;
    console.log(line);
  };

  /** Warn without smashing the live progress line. */
  const warnProgress = (message: string) => {
    if (liveTty && progressDirty) {
      process.stdout.write("\n");
      progressDirty = false;
    }
    console.warn(message);
  };

  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i]!;
    const batch = invidious ? [id] : ids.slice(i, i + 50);
    if (!invidious && i % 50 !== 0) continue;

    let channels: YouTubeChannel[] = [];
    try {
      channels = await client.listChannels(batch);
    } catch (error) {
      failed += batch.length;
      warnProgress(
        `listChannels failed at ${i + 1}/${ids.length} (${batch[0]}) — skip. ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      await sleep(gapMs * 2);
      logProgress(Math.min(i + batch.length, ids.length), true);
      continue;
    }

    await sleep(gapMs);

    for (const channel of channels) {
      if (seen.has(channel.id)) continue;
      if (
        !matchesSubscriberRange(
          channel.subscriberVisibility,
          channel.subscriberCount,
          ICP_MIN_SUBSCRIBERS,
          ICP_MAX_SUBSCRIBERS,
        )
      ) {
        outOfBand += 1;
        continue;
      }
      seen.add(channel.id);
      rows.push(channelRow(channel));
    }

    const done = Math.min(i + batch.length, ids.length);
    if (rows.length - lastFlush >= FLUSH_EVERY) {
      writeCsv(outPath, rows);
      lastFlush = rows.length;
    }
    logProgress(done);
  }

  logProgress(ids.length, true);

  if (rows.length === 0) {
    // Do not leave a header-only CSV — Preview would fail and the UI looks "stuck".
    try {
      if (existsSync(outPath)) unlinkSync(outPath);
    } catch {
      // ignore
    }
    console.log(
      `No ICP-band rows (out of band: ${outOfBand}, lookup errors: ${failed}) — removed empty staged CSV if present.`,
    );
    return;
  }

  writeCsv(outPath, rows);
  console.log(
    `Wrote ${rows.length} ICP-band channels to CSV (out of band: ${outOfBand}, lookup errors: ${failed}) → ${outPath}`,
  );

  if (hasFlag("--no-import")) {
    console.log("Skipped auto-import (--no-import). Open Import CSV to preview the staged file.");
    return;
  }

  const { queueStagedImport } = await import("../lib/imports/queue-staged");
  const { prisma } = await import("../lib/db");
  try {
    const queued = await queueStagedImport(path.basename(outPath));
    if (!queued) {
      console.log("Staged CSV was empty after write — nothing to import.");
      return;
    }
    console.log(
      `Queued import of ${queued.rowCount} rows → job ${queued.processingJobId} (CSV deleted when import finishes)`,
    );
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Build CSV failed.");
  process.exitCode = 1;
});
