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
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "fs";
import path from "path";
import { toCsv } from "../lib/csv";
import { DISCOVERY_DOMAINS } from "../lib/discovery-catalog";
import { ICP_MAX_SUBSCRIBERS, ICP_MIN_SUBSCRIBERS } from "../lib/icp/audience";
import {
  ICP_BUILD_LOCK_PATH,
  ICP_BUILD_STALE_LOCK_MS,
  patchIcpBuildProgress,
  readIcpBuildProgress,
  writeIcpBuildProgress,
  type IcpBuildProgress,
} from "../lib/imports/icp-build-progress";
import { paths } from "../lib/paths";
import {
  createYouTubeClient,
  matchesSubscriberRange,
  type CatalogClient,
  type YouTubeChannel,
} from "../lib/youtube/client";
import { createInvidiousClient, invidiousInstance } from "../lib/youtube/invidious";

const DEFAULT_OUT = path.join(paths.stagedImports, "icp-import.csv");
const LOCK_PATH = ICP_BUILD_LOCK_PATH;
const STALE_LOCK_MS = ICP_BUILD_STALE_LOCK_MS;

/** One YouTube search phrase per taxonomy path (`lib/discovery-catalog.ts`). */
const TAXONOMY_QUERIES = DISCOVERY_DOMAINS.map((domain) => domain.query);

const YOUTUBE_GAP_MS = 400;
/**
 * Default pause between Invidious calls for a self-hosted instance on the same
 * Docker network. Public shared instances often need ~1500ms — override with
 * `--gap 1500` (or env `ICP_INVIDIOUS_GAP_MS`) if you see many 429s.
 */
const INVIDIOUS_GAP_MS = 500;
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

function lockHolderAlive(lockPath: string): boolean {
  try {
    const firstLine = readFileSync(lockPath, "utf8").split(/\r?\n/)[0]?.trim() ?? "";
    const pid = Number(firstLine);
    if (!Number.isInteger(pid) || pid <= 0) return true;
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? (error as { code: unknown }).code : null;
    // ESRCH = no such process → stale. EPERM = alive but not ours → treat as held.
    return code !== "ESRCH";
  }
}

/** Process-local lock so two builds (cron + manual, or missing flock) do not race. */
function acquireBuildLock(): { release: () => void } | { blocked: string } {
  mkdirSync(paths.stagedImports, { recursive: true });
  if (existsSync(LOCK_PATH)) {
    try {
      const age = Date.now() - statSync(LOCK_PATH).mtimeMs;
      const alive = lockHolderAlive(LOCK_PATH);
      if (age < STALE_LOCK_MS && alive) {
        const ageMin = Math.round(age / 60_000);
        return {
          blocked:
            `Lock held at ${LOCK_PATH} (~${ageMin} min old, process still alive). ` +
            `Wait for it to finish, or remove the file if you are sure nothing is building.`,
        };
      }
      unlinkSync(LOCK_PATH);
      if (!alive) {
        console.warn(`Removed stale ICP CSV lock (dead PID): ${LOCK_PATH}`);
      } else {
        console.warn(`Removed stale ICP CSV lock (>${STALE_LOCK_MS / 3_600_000}h): ${LOCK_PATH}`);
      }
    } catch {
      return { blocked: `Could not inspect lock at ${LOCK_PATH}.` };
    }
  }
  try {
    writeFileSync(LOCK_PATH, `${process.pid}\n${new Date().toISOString()}\n`, { flag: "wx" });
  } catch {
    return {
      blocked:
        `Could not create lock at ${LOCK_PATH} (another build started at the same time). Retry in a moment.`,
    };
  }
  return {
    release: () => {
      try {
        unlinkSync(LOCK_PATH);
      } catch {
        // already gone
      }
    },
  };
}

async function main() {
  const lock = acquireBuildLock();
  if ("blocked" in lock) {
    console.error(`Another ICP CSV build is already running. ${lock.blocked}`);
    process.exitCode = 0;
    return;
  }
  const releaseLock = lock.release;

  try {
    await runBuild();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Build CSV failed.";
    const existing = readIcpBuildProgress();
    writeIcpBuildProgress({
      status: "failed",
      phase: "done",
      source: existing?.source ?? "unknown",
      startedAt: existing?.startedAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      message,
      search: existing?.search,
      enrich: existing?.enrich,
      rowCount: existing?.rowCount,
    });
    console.error(message);
    process.exitCode = 1;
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
  const gapOverride = Number(
    argValue("--gap", "") || process.env.ICP_INVIDIOUS_GAP_MS || "",
  );
  const gapMs = invidious
    ? Number.isFinite(gapOverride) && gapOverride >= 0
      ? Math.min(10_000, gapOverride)
      : INVIDIOUS_GAP_MS
    : YOUTUBE_GAP_MS;

  let progress: IcpBuildProgress = {
    status: "running",
    phase: "starting",
    source: label,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    message: "Starting ICP CSV build…",
  };
  writeIcpBuildProgress(progress);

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

  progress = patchIcpBuildProgress(progress, {
    phase: "search",
    message: "Searching channels…",
    search: { queriesDone: 0, queriesTotal: searchQueries.length, candidates: 0 },
  });

  const candidateIds = new Set<string>();
  for (let qi = 0; qi < searchQueries.length; qi += 1) {
    const query = searchQueries[qi]!;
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
    progress = patchIcpBuildProgress(progress, {
      phase: "search",
      message: `Searching… ${qi + 1}/${searchQueries.length}`,
      search: {
        queriesDone: qi + 1,
        queriesTotal: searchQueries.length,
        candidates: candidateIds.size,
      },
    });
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

  progress = patchIcpBuildProgress(progress, {
    phase: "enrich",
    message: `Enriching ${ids.length} candidates…`,
    enrich: {
      done: 0,
      total: ids.length,
      inCsv: 0,
      outOfBand: 0,
      errors: 0,
      pct: ids.length === 0 ? 100 : 0,
    },
  });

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

  const publishUiProgress = (done: number) => {
    const pct = ids.length === 0 ? 100 : Math.min(100, Math.round((done / ids.length) * 100));
    progress = patchIcpBuildProgress(progress, {
      phase: "enrich",
      message: formatProgress(done),
      enrich: {
        done,
        total: ids.length,
        inCsv: rows.length,
        outOfBand,
        errors: failed,
        pct,
      },
    });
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
      if (force || now - lastProgressLogMs >= PROGRESS_LOG_MS || done >= ids.length) {
        lastProgressLogMs = now;
        publishUiProgress(done);
      }
      return;
    }
    if (!force && now - lastProgressLogMs < PROGRESS_LOG_MS && done < ids.length) return;
    lastProgressLogMs = now;
    console.log(line);
    publishUiProgress(done);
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
    const emptyMsg = `No ICP-band rows (out of band: ${outOfBand}, lookup errors: ${failed}) — removed empty staged CSV if present.`;
    console.log(emptyMsg);
    patchIcpBuildProgress(progress, {
      status: "empty",
      phase: "done",
      message: emptyMsg,
      rowCount: 0,
      enrich: {
        done: ids.length,
        total: ids.length,
        inCsv: 0,
        outOfBand,
        errors: failed,
        pct: 100,
      },
    });
    return;
  }

  progress = patchIcpBuildProgress(progress, {
    phase: "write",
    message: `Writing ${rows.length} channels to CSV…`,
    rowCount: rows.length,
  });
  writeCsv(outPath, rows);
  console.log(
    `Wrote ${rows.length} ICP-band channels to CSV (out of band: ${outOfBand}, lookup errors: ${failed}) → ${outPath}`,
  );

  if (hasFlag("--no-import")) {
    console.log("Skipped auto-import (--no-import). Open Import CSV to preview the staged file.");
    patchIcpBuildProgress(progress, {
      status: "ready",
      phase: "done",
      message: `Wrote ${rows.length} rows — import skipped (--no-import). Preview under On the server.`,
      rowCount: rows.length,
    });
    return;
  }

  progress = patchIcpBuildProgress(progress, {
    phase: "queue",
    message: `Queueing import of ${rows.length} rows…`,
    rowCount: rows.length,
  });

  const { queueStagedImport } = await import("../lib/imports/queue-staged");
  const { prisma } = await import("../lib/db");
  try {
    const queued = await queueStagedImport(path.basename(outPath));
    if (!queued) {
      console.log("Staged CSV was empty after write — nothing to import.");
      patchIcpBuildProgress(progress, {
        status: "empty",
        phase: "done",
        message: "Staged CSV was empty after write — nothing to import.",
        rowCount: 0,
      });
      return;
    }
    console.log(
      `Queued import of ${queued.rowCount} rows → job ${queued.processingJobId} (CSV deleted when import finishes)`,
    );
    patchIcpBuildProgress(progress, {
      status: "queued",
      phase: "done",
      message: `Queued import of ${queued.rowCount} rows`,
      rowCount: queued.rowCount,
      queued: {
        rowCount: queued.rowCount,
        processingJobId: queued.processingJobId,
      },
    });
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

main();
