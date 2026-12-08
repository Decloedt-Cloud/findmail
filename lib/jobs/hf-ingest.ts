/**
 * `INGEST_HF_CHANNELS` — the Hugging Face ingest as a tracked job.
 *
 * `scripts/ingest-hf-channels.ts` does the same work in the foreground. This
 * module is the same pipeline with a row in `ProcessingJob`: progress on the
 * dashboard, cancellation between candidates, stale-run recovery, and the
 * counters the Processing jobs page already renders. The enrich loop itself is
 * shared (`lib/hf/enrich.ts`); nothing is duplicated between the two paths.
 *
 * The worker repeats the run on a cron (`HF_INGEST_CRON`, every hour by
 * default). A scheduled run steps aside for the harvest and for the operator's
 * pause switch. A Discover search or an ICP match does not hold it back: that is
 * a person's job, short and bursty, so the ingest runs underneath it at its own
 * pace rather than stopping and sitting out the minimum gap. The dataset is a
 * snapshot of ids, so a run that finds nothing new is cheap to skip — the gap
 * after the previous run (`HF_INGEST_MIN_GAP_MS`) keeps a restart from queueing
 * a second slice right behind the one that just finished.
 *
 * The dashboard card and `npm run ingest:hf` still start a run on demand.
 */

import { MAX_CREATOR_SUBSCRIBERS, MIN_CREATOR_SUBSCRIBERS } from "@/lib/constants";
import { prisma } from "@/lib/db";
import {
  HF_BUDGET_MS_PER_CHANNEL,
  HF_INGEST_CEILING,
  HF_INGEST_DEFAULT_TARGET,
  clampHfTarget,
  hfMaxPages,
  hfRunBudgetMs,
  hfSamplingBudgetMs,
} from "@/lib/hf/budget";
import { HF_INGEST_DEFAULT_CRON, hfIngestCron } from "@/lib/hf/cron";
import { enrichHfCandidates, type HfIngestCounters } from "@/lib/hf/enrich";
import { sampleHfChannels } from "@/lib/hf/sample";
import { isHarvestPaused } from "@/lib/jobs/harvest-icp";
import { SLICE_COUNTRIES } from "@/lib/jobs/harvest-slice";
import { createCallPacer } from "@/lib/jobs/harvest-pace";
import { isStaleHarvestRun } from "@/lib/jobs/harvest-stale";
import {
  HARVEST_SWEEP_TYPES,
  SWEEP_OPEN_STATUSES,
} from "@/lib/jobs/sweep-types";
import { recoverStaleUserSweeps } from "@/lib/jobs/user-sweep-recovery";
import { JobCancelled, isCancelled, markRunning, throwIfCancelled } from "@/lib/jobs/progress";
import { enqueueProcessingJob, removeQueuedBullJob } from "@/lib/jobs/queue";
import { logger } from "@/lib/logger";
import { createCatalogClient } from "@/lib/youtube/catalog-client";
import { catalogAvailability, readCatalogSource } from "@/lib/youtube/catalog-source";

/**
 * Channels one run may ask for. The budget is derived from the target itself
 * (`lib/hf/budget.ts`), so this is only a guard against a typo: a run of 10,000
 * asks for 10,000 and gets a budget that fits them.
 */
export const HF_INGEST_MAX_TARGET = HF_INGEST_CEILING;
export { HF_INGEST_DEFAULT_TARGET, clampHfTarget };
/** Dataset pages one run reads, scaled with its target. */
export { hfMaxPages, hfRunBudgetMs };

/**
 * When the worker repeats the run. Defined in `lib/hf/cron.ts` so the default and
 * the `off` switch are testable without Prisma or Redis; imported here because
 * the sweep gate reads it, re-exported so callers keep importing from the job.
 */
export { HF_INGEST_DEFAULT_CRON, hfIngestCron };

/**
 * Channels one scheduled run asks for. This is only the default: the operator
 * sets the real figure on the dashboard (`readHfIngestTarget`), which is stored
 * in `AppSetting` so the scheduler and the button agree and it survives a
 * restart. `HF_INGEST_TARGET` seeds it until someone saves a value.
 */
function envHfIngestTarget(): number {
  const raw = process.env.HF_INGEST_TARGET;
  const wanted = Number.isFinite(Number(raw)) && Number(raw) > 0 ? Number(raw) : HF_INGEST_DEFAULT_TARGET;
  return clampHfTarget(wanted);
}

export const HF_INGEST_TARGET_KEY = "hfIngest.target";

/** The size of the next run: the operator's choice, else the env default. */
export async function readHfIngestTarget(): Promise<number> {
  const setting = await prisma.appSetting.findUnique({ where: { key: HF_INGEST_TARGET_KEY } });
  if (!setting) return envHfIngestTarget();
  const parsed = Math.floor(Number(setting.value));
  if (!Number.isFinite(parsed) || parsed < 1) return envHfIngestTarget();
  return clampHfTarget(parsed);
}

export async function writeHfIngestTarget(value: unknown): Promise<number> {
  const target = clampHfTarget(value);
  await prisma.appSetting.upsert({
    where: { key: HF_INGEST_TARGET_KEY },
    create: { key: HF_INGEST_TARGET_KEY, value: String(target) },
    update: { value: String(target) },
  });
  logger.info("hf ingest target changed", { target });
  return target;
}

function numberFromEnv(name: string, fallback: number) {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

/** Same rate the continuous harvest runs at, so the two never fight. */
const CALL_GAP_MS = numberFromEnv("HF_INGEST_CALL_GAP_MS", 250);
/** Rows crawled at once. Raise only if the log shows no 429 / 503. */
const CONCURRENCY = numberFromEnv("HF_INGEST_CONCURRENCY", 8);
/** Comment reads per channel. Zero keeps the run fast; raise for a stronger language signal. */
const COMMENT_VIDEOS = numberFromEnv("HF_INGEST_COMMENT_VIDEOS", 0);
/** Ids per `IN (...)` when checking which sampled channels are already stored. */
const EXISTING_CHUNK = 2_000;
/** Calls a candidate costs before the contact crawl: one browse, up to two pages. */
const CALLS_PER_CANDIDATE = 3;
/**
 * Seconds one channel is expected to cost, for the run budget and the card's
 * estimate. The paced calls are 750 ms of it; the rest pays for the crawl of the
 * creator's own site. Raise it on a slower instance rather than lowering the
 * target — a budget that is too small only means the run resumes next tick.
 */
const BUDGET_MS_PER_CHANNEL = numberFromEnv("HF_INGEST_MS_PER_CHANNEL", HF_BUDGET_MS_PER_CHANNEL);

/**
 * Floor milliseconds one channel costs at this install's pacing — the number the
 * dashboard turns into "about N minutes" while the operator types a target. It
 * is the paced calls only; the contact crawl depends on the creators' own sites.
 */
export function hfIngestMsPerChannel(): number {
  return CALL_GAP_MS * CALLS_PER_CANDIDATE;
}

/**
 * Minimum space between two runs, whatever started the previous one. A worker
 * restart re-registers the cron; without this it could fire one minute after a
 * manual run and read the same slice twice.
 */
const MIN_GAP_MS = numberFromEnv("HF_INGEST_MIN_GAP_MS", 30 * 60 * 1000);
/**
 * Whether a running ingest steps aside when the *harvest* takes the catalog
 * source back. On by default: both are continuous sweeps pacing at 4 requests
 * per second each, and reading one instance at 8/s walks into a 429. A run that
 * yields is marked `PARTIALLY_COMPLETED` and continues on the next tick — the
 * channels already stored are skipped for free.
 *
 * A person's job never triggers this: see `harvestHoldsSource`.
 *
 * Set `HF_INGEST_YIELD=0` to let one long ingest overlap the harvest (pause the
 * harvest instead if you want a clean, uninterrupted pull).
 */
const YIELD_TO_SWEEP = !/^(0|false|no|off)$/i.test((process.env.HF_INGEST_YIELD ?? "").trim());

/**
 * Whether a long background sweep is holding the catalog source.
 *
 * Only the harvest counts. A person's Discover search or ICP match is short and
 * has somebody waiting on it, but it is a burst against the instance, not a
 * second continuous sweep: stopping the ingest for it cost far more than the
 * overlap does (the run ends, and the minimum gap keeps it dead for 30 minutes
 * before a three-minute match is even over). The ingest paces itself
 * (`HF_INGEST_CALL_GAP_MS`), so it simply keeps going underneath.
 */
async function harvestHoldsSource(): Promise<boolean> {
  const harvest = await prisma.processingJob.findFirst({
    where: { type: { in: HARVEST_SWEEP_TYPES }, status: { in: SWEEP_OPEN_STATUSES } },
    select: { id: true },
  });
  return Boolean(harvest);
}

export type HfIngestLive = {
  phase: "sample" | "enrich" | "done";
  /** Candidates collected so far (during sampling) or browsed (during enrich). */
  checked: number;
  /** Target during sampling, then the number of candidates collected. */
  total: number;
  kept: number;
  duplicates: number;
  outOfBand: number;
  noContact: number;
  unreadable: number;
  errors: number;
};

export type HfIngestPayload = {
  hfIngest: true;
  target: number;
  countries: string[];
  live?: HfIngestLive;
  summary?: string;
};

export type { HfIngestCounters };

/**
 * The phase a run is in, read from its payload, or null for a run the worker has
 * not picked yet (no `live` written). The card uses it to say *what* the numbers
 * count: ids collected from the dataset during sampling, channels browsed after.
 */
export function hfIngestLivePhase(raw: unknown): HfIngestLive["phase"] | null {
  const phase = readPayload(raw)?.live?.phase;
  return phase === "sample" || phase === "enrich" || phase === "done" ? phase : null;
}

function readPayload(raw: unknown): HfIngestPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Partial<HfIngestPayload>;
  if (row.hfIngest !== true) return null;
  const rawTarget = Number(row.target);
  if (!Number.isFinite(rawTarget) || rawTarget < 1) return null;
  const target = clampHfTarget(rawTarget);
  const countries = Array.isArray(row.countries)
    ? row.countries.filter((code): code is string => typeof code === "string" && /^[A-Za-z]{2}$/.test(code.trim()))
    : [];
  return {
    hfIngest: true,
    target,
    countries: countries.length > 0 ? countries.map((code) => code.trim().toUpperCase()) : [...SLICE_COUNTRIES],
    live: row.live,
    summary: row.summary,
  };
}

function emptyLive(target: number): HfIngestLive {
  return {
    phase: "sample",
    checked: 0,
    total: target,
    kept: 0,
    duplicates: 0,
    outOfBand: 0,
    noContact: 0,
    unreadable: 0,
    errors: 0,
  };
}

/**
 * Which catalog source a run would read, and whether it is configured at all.
 * Same decision `createCatalogClient` makes, so the card never promises a run
 * that would fail on its first call.
 */
export async function hfIngestAvailability(): Promise<{
  available: boolean;
  source: "invidious" | "youtube" | null;
}> {
  const availability = catalogAvailability();
  const saved = await readCatalogSource();
  if (saved === "invidious" && availability.invidious) return { available: true, source: "invidious" };
  if (availability.youtube) return { available: true, source: "youtube" };
  return { available: false, source: null };
}

export async function hfIngestBlockedReason(): Promise<string | null> {
  const { available } = await hfIngestAvailability();
  if (!available) {
    return "No catalog source is configured. Set INVIDIOUS_INSTANCE or YOUTUBE_API_KEY on the server and restart the worker.";
  }
  const running = await prisma.processingJob.findFirst({
    where: { type: "INGEST_HF_CHANNELS", status: { in: ["QUEUED", "RUNNING"] } },
    select: { id: true },
  });
  if (running) return "A Hugging Face ingest run is already queued or running.";
  return null;
}

/**
 * Why the *scheduler* must not queue a slice now, on top of the manual gate.
 *
 * The harvest is the primary sweep and reads the same catalog source, so the
 * two never run together: an ingest that queued itself in front of a harvest
 * would double the rate against one instance. A person's Discover search or ICP
 * match is not a reason to skip the tick — it is a short burst, and the ingest
 * paces itself; refusing here would cost a full cron interval for nothing.
 */
export async function hfIngestSweepBlockedReason(now = new Date()): Promise<string | null> {
  if (!hfIngestCron()) return "The scheduled ingest is off.";
  const manual = await hfIngestBlockedReason();
  if (manual) return manual;
  if (await isHarvestPaused()) return "Background filling is paused with the harvest.";
  const harvest = await prisma.processingJob.findFirst({
    where: { type: { in: HARVEST_SWEEP_TYPES }, status: { in: SWEEP_OPEN_STATUSES } },
    select: { id: true },
  });
  if (harvest) return "The harvest run is in the way; the ingest waits for it.";

  const last = await prisma.processingJob.findFirst({
    where: { type: "INGEST_HF_CHANNELS" },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  if (last && now.getTime() - last.createdAt.getTime() < MIN_GAP_MS) {
    return "The previous ingest run started less than the minimum gap ago.";
  }
  return null;
}

/**
 * Close a run a killed worker left behind. Without this, one rebuild wedges the
 * card on "running" forever: BullMQ never retries the job (`attempts: 1`).
 *
 * The deadline is the run's *own* budget, read from its payload, so a 20,000
 * channel run is not called dead at the moment a 1,000 channel run would be.
 */
export async function recoverStaleHfIngestRuns(now = new Date()): Promise<number> {
  const rows = await prisma.processingJob.findMany({
    where: { type: "INGEST_HF_CHANNELS", status: { in: ["QUEUED", "RUNNING"] } },
    select: { id: true, status: true, startedAt: true, createdAt: true, bullJobId: true, payload: true },
  });
  const stale = rows.filter((row) => {
    /* A row the worker just wrote has its payload; a malformed one falls back to
       the smallest budget, which errs on closing it rather than wedging the card. */
    const target = readPayload(row.payload)?.target ?? HF_INGEST_DEFAULT_TARGET;
    /* Sampling runs before the first candidate is browsed, so the deadline covers
       it too — otherwise a healthy run looks dead while it is still sampling. */
    const budget = hfRunBudgetMs(target, { msPerChannel: BUDGET_MS_PER_CHANNEL }) + hfSamplingBudgetMs(target);
    return isStaleHarvestRun(row, budget, now);
  });
  for (const row of stale) {
    await prisma.processingJob.update({
      where: { id: row.id },
      data: {
        status: "CANCELLED",
        completedAt: now,
        errorSummary: "Recovered: the worker stopped before this run finished.",
      },
    });
    await removeQueuedBullJob(row.bullJobId).catch(() => undefined);
  }
  if (stale.length > 0) logger.warn("hf ingest stale runs recovered", { count: stale.length });
  return stale.length;
}

export type HfIngestOptions = {
  target?: number;
  /** Two-letter markets. Omitted (or empty) samples every `SLICE_COUNTRIES` market. */
  countries?: string[];
  userId?: string | null;
};

/**
 * Close the runs a killed worker left behind — ours, and the user jobs whose
 * `RUNNING` row would otherwise hold the catalog source against us for good.
 *
 * Both gates read "already queued or running", and neither type is retried by
 * BullMQ (`attempts: 1`), so a row left by a rebuild blocks the sweep until
 * something closes it. Failure here is logged and never blocks the caller: a
 * recovery that cannot run must not also stop the ingest from running.
 */
export async function recoverStaleIngestRuns(now = new Date()): Promise<void> {
  for (const recover of [recoverStaleHfIngestRuns, recoverStaleUserSweeps]) {
    await recover(now).catch((error) => {
      logger.warn("stale run recovery skipped", {
        message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
      });
    });
  }
}

/**
 * Queue one run now. Returns the job id, or throws when nothing can start — the
 * caller prints the reason instead of pretending a run was queued.
 */
export async function queueHfIngest(options: HfIngestOptions = {}): Promise<string> {
  /* A run the worker never finished must not block every later start. */
  await recoverStaleIngestRuns();
  const blocked = await hfIngestBlockedReason();
  if (blocked) throw new Error(blocked);

  const target = clampHfTarget(options.target ?? (await readHfIngestTarget()));
  const countries = (options.countries ?? [])
    .map((code) => code.trim().toUpperCase())
    .filter((code) => /^[A-Z]{2}$/.test(code));

  const job = await prisma.processingJob.create({
    data: {
      type: "INGEST_HF_CHANNELS",
      name: `Hugging Face ingest · ${target} channels · ${countries.length > 0 ? countries.join(", ") : "all markets"}`,
      payload: {
        hfIngest: true,
        target,
        countries: countries.length > 0 ? countries : [...SLICE_COUNTRIES],
      } satisfies HfIngestPayload,
      totalRecords: target,
      userId: options.userId ?? null,
    },
  });
  await enqueueProcessingJob(job.id);
  logger.info("hf ingest queued", { processingJobId: job.id, target, countries });
  return job.id;
}

/**
 * Queue the next slice when the worker is free. Returns null when the ingest
 * cannot run now — no catalog source, the ingest is off, a harvest or a user
 * job in the way, or too soon after the previous run. The scheduler calls this
 * on every tick; the dashboard reads the same gate so it never promises a run
 * that will not start.
 */
export async function ensureHfIngestJob(now = new Date()): Promise<string | null> {
  /* A run the worker never finished must not block the sweep forever. */
  await recoverStaleIngestRuns(now);
  const blocked = await hfIngestSweepBlockedReason(now);
  if (blocked) {
    logger.info("hf ingest sweep skipped", { reason: blocked });
    return null;
  }
  const id = await queueHfIngest();
  logger.info("hf ingest swept", { processingJobId: id, cron: hfIngestCron() });
  return id;
}

export async function runHfIngest(jobId: string) {
  const job = await prisma.processingJob.findUnique({ where: { id: jobId } });
  if (!job) throw new Error("Hugging Face ingest job is missing");
  if (!(await markRunning(jobId))) return;

  const payload = readPayload(job.payload);
  if (!payload) throw new Error("Hugging Face ingest payload is missing its target or markets");

  const availability = await hfIngestAvailability();
  if (!availability.available) {
    throw new Error(
      "No catalog source is configured. Set INVIDIOUS_INSTANCE or YOUTUBE_API_KEY on the server and restart the worker.",
    );
  }

  const live = emptyLive(payload.target);
  const startedAt = Date.now();
  const budgetMs = hfRunBudgetMs(payload.target, { msPerChannel: BUDGET_MS_PER_CHANNEL });
  const pages = hfMaxPages(payload.target);
  let lastWrite = 0;
  let sampled = 0;
  /* Set when the harvest (or a person's search) takes the catalog source back
     from this run; the enrich loop then stops starting new candidates. */
  let yielded = false;
  let lastYieldCheck = 0;

  const publish = async (phase: HfIngestLive["phase"] = live.phase, force = false) => {
    const now = Date.now();
    if (!force && now - lastWrite < 2_000) return;
    lastWrite = now;
    const total = phase === "sample" ? Math.max(payload.target, 1) : Math.max(live.total, 1);
    const processed = phase === "sample" ? sampled : live.checked;
    const progress =
      phase === "sample"
        ? Math.min(15, Math.round((sampled / Math.max(payload.target, 1)) * 15))
        : Math.min(99, 15 + Math.round((live.checked / total) * 84));
    live.phase = phase;
    await prisma.processingJob.update({
      where: { id: jobId },
      data: {
        processedRecords: processed,
        totalRecords: total,
        progress,
        successCount: live.kept,
        failureCount: live.errors,
        duplicatesPrevented: live.duplicates,
        noEmailCount: live.noContact,
        payload: { ...payload, live },
      },
    });
  };

  logger.info("hf ingest started", {
    jobId,
    target: payload.target,
    countries: payload.countries,
    source: availability.source,
    budgetMinutes: Math.round(budgetMs / 60_000),
    pages,
  });

  /* A run longer than the harvest's tick would otherwise read the same instance
     at the same time as the sweep. Checked at most every 10s: a query per
     candidate would cost more than the crawl it protects. */
  const shouldYield = async () => {
    if (yielded) return true;
    if (!YIELD_TO_SWEEP) return false;
    const nowTs = Date.now();
    if (nowTs - lastYieldCheck < 10_000) return false;
    lastYieldCheck = nowTs;
    yielded = await harvestHoldsSource();
    return yielded;
  };

  try {
    await throwIfCancelled(jobId);

    const sample = await sampleHfChannels({
      target: payload.target,
      maxPages: pages,
      markets: payload.countries,
      shouldStop: async () => (await isCancelled(jobId)) || (await shouldYield()),
      onProgress: (state) => {
        sampled = state.kept;
        void publish("sample").catch((error) => {
          logger.warn("hf ingest progress write failed", {
            jobId,
            message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
          });
        });
      },
    });
    /* Sampling answers `shouldStop` by returning what it has; a cancel still
       leaves the run cancelled instead of moving on to the enrich phase. */
    await throwIfCancelled(jobId);

    if (sample.fatal && sample.channels.length === 0) {
      throw new Error(sample.fatal);
    }
    sampled = sample.channels.length;
    live.total = sample.channels.length;

    /* The harvest took the source back while sampling: stop here and let the
       next tick continue, instead of crawling channels at the same time as the
       sweep. Nothing was browsed, so the summary says why rather than "0 kept". */
    if (yielded) {
      const summary =
        `Yielded to the harvest after sampling ${sample.channels.length} channel(s); the next run continues.`;
      await prisma.processingJob.update({
        where: { id: jobId },
        data: {
          status: "PARTIALLY_COMPLETED",
          progress: 100,
          processedRecords: 0,
          totalRecords: Math.max(payload.target, 1),
          errorSummary: summary,
          completedAt: new Date(),
          payload: { ...payload, live, summary },
        },
      });
      logger.info("hf ingest yielded during sampling", { jobId, sampled: sample.channels.length });
      return;
    }

    live.phase = "enrich";
    await publish("enrich", true);

    if (sample.channels.length === 0) {
      const summary = `No channel sampled from ${payload.target} target. Raise the target or widen the markets.`;
      await prisma.processingJob.update({
        where: { id: jobId },
        data: {
          status: "COMPLETED",
          progress: 100,
          processedRecords: 0,
          totalRecords: Math.max(payload.target, 1),
          completedAt: new Date(),
          payload: { ...payload, live, summary },
        },
      });
      logger.info("hf ingest completed with nothing sampled", { jobId });
      return;
    }

    /* Read once, in batches: a 50,000-channel target would otherwise be one
       `IN (...)` with 50,000 parameters, which is past what Postgres will bind. */
    const existing = new Set<string>();
    const ids = sample.channels.map((channel) => channel.channelId);
    for (let index = 0; index < ids.length; index += EXISTING_CHUNK) {
      const rows = await prisma.creator.findMany({
        select: { youtubeChannelId: true },
        where: { youtubeChannelId: { in: ids.slice(index, index + EXISTING_CHUNK) } },
      });
      for (const row of rows) existing.add(row.youtubeChannelId);
    }

    const client = await createCatalogClient(createCallPacer(fetch, CALL_GAP_MS), { readCountry: false });

    const { counters, stopped } = await enrichHfCandidates({
      candidates: sample.channels,
      existing,
      client,
      commentVideos: COMMENT_VIDEOS,
      concurrency: CONCURRENCY,
      maxRunMs: budgetMs,
      beforeCandidate: () => throwIfCancelled(jobId),
      shouldStop: shouldYield,
      /* The counters belong to the loop, not to this function's `live`. Copying
         them on every callback is what makes the card move: without it, each
         throttled write sent `checked: 0, kept: 0` for the whole enrich phase,
         so a run that was browsing thousands of channels showed 0/target and
         "0 kept" until the loop ended and the final object was assigned. */
      onProgress: (counters) => {
        Object.assign(live, counters);
        return publish("enrich");
      },
    });

    Object.assign(live, counters);
    live.phase = "done";
    await publish("done", true);

    /* A stop is not a failure: what was browsed is stored, and the remaining
       candidates are left for a later run. The summary says which wall it hit. */
    const summary =
      `${live.kept} kept · ${live.checked} browsed · ${live.outOfBand} outside ` +
      `${MIN_CREATOR_SUBSCRIBERS}–${MAX_CREATOR_SUBSCRIBERS} · ${live.noContact} no usable contact · ` +
      `${live.unreadable} unreadable · ${live.duplicates} already in the catalog · ${live.errors} errors` +
      (stopped === "quota"
        ? " — stopped: the catalog source spent its quota."
        : stopped === "rate-limit"
          ? " — stopped: the catalog source is rate-limiting; retry later."
          : stopped === "yielded"
            ? " — yielded: the harvest took the catalog source; the rest continues on the next run."
            : stopped === "budget"
              ? ` — stopped: the ${Math.round(budgetMs / 60_000)} min budget for ${payload.target} channels was reached; the rest continues on the next run.`
              : "");

    await prisma.processingJob.update({
      where: { id: jobId },
      data: {
        status: stopped ? "PARTIALLY_COMPLETED" : "COMPLETED",
        progress: 100,
        processedRecords: live.checked,
        totalRecords: Math.max(live.total, 1),
        successCount: live.kept,
        failureCount: live.errors,
        duplicatesPrevented: live.duplicates,
        noEmailCount: live.noContact,
        errorSummary: stopped ? summary.slice(0, 800) : null,
        completedAt: new Date(),
        payload: { ...payload, live, summary: summary.slice(0, 500) },
      },
    });
    logger.info("hf ingest completed", {
      jobId,
      kept: live.kept,
      checked: live.checked,
      noContact: live.noContact,
      outOfBand: live.outOfBand,
      errors: live.errors,
      stopped,
      minutes: Math.max(1, Math.round((Date.now() - startedAt) / 60_000)),
    });
  } catch (error) {
    if (error instanceof JobCancelled || (await isCancelled(jobId))) {
      const current = await prisma.processingJob.findUnique({
        where: { id: jobId },
        select: { errorSummary: true },
      });
      await prisma.processingJob.updateMany({
        where: { id: jobId, status: { in: ["QUEUED", "RUNNING", "CANCELLED"] } },
        data: {
          status: "CANCELLED",
          completedAt: new Date(),
          errorSummary: current?.errorSummary ?? "Cancelled",
        },
      });
      logger.info("hf ingest cancelled", { jobId });
      return;
    }
    const message = error instanceof Error ? error.message : "Hugging Face ingest failed.";
    logger.error("hf ingest failed", { jobId, message });
    await prisma.processingJob.update({
      where: { id: jobId },
      data: { status: "FAILED", errorSummary: message.slice(0, 800), completedAt: new Date() },
    });
    throw error;
  }
}
