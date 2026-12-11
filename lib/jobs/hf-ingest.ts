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
} from "@/lib/hf/budget";
import { HF_INGEST_DEFAULT_CRON, hfIngestCron } from "@/lib/hf/cron";
import { enrichHfCandidates, emptyCounters, type HfIngestCounters, type HfStopReason } from "@/lib/hf/enrich";
import { sampleHfChannels } from "@/lib/hf/sample";
import {
  clearHfCandidates,
  markHfCandidateDone,
  readHfResumeState,
  readPendingHfCandidates,
  saveHfCandidates,
} from "@/lib/jobs/hf-candidates";
import { SLICE_COUNTRIES } from "@/lib/jobs/harvest-slice";
import { createCallPacer } from "@/lib/jobs/harvest-pace";
import { HARVEST_QUEUED_STALE_MS, HEARTBEAT_STALE_MS, isStaleByHeartbeat } from "@/lib/jobs/harvest-stale";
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
/** Candidates read and browsed per pass. Bounds the memory a resumed run loads. */
const PENDING_PAGE = 500;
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
 * Extra gap one ingest takes while the harvest is reading the same instance.
 *
 * Two sweeps at 4 requests/s each walks into a 429, and a 429 ends a run. So the
 * ingest does not stop any more: it drops to one request per `SLOW_GAP_MS` for as
 * long as the harvest is running, then takes its normal pace back. Stopping was
 * the wrong answer — the run ended and the 30-minute minimum gap kept it dead
 * long after the harvest was over.
 */
const SLOW_GAP_MS = numberFromEnv("HF_INGEST_SLOW_GAP_MS", 1_000);
/**
 * Opt-in: end the run instead of slowing down when the harvest takes the source.
 *
 * Off by default. It used to be on, which made a scheduled run die a few minutes
 * in almost every time, because the harvest cron (`HARVEST_CRON`) runs every 30
 * minutes. Set `HF_INGEST_YIELD_STOP=1` to get the hard stop back.
 */
const STOP_FOR_HARVEST = /^(1|true|yes|on)$/i.test((process.env.HF_INGEST_YIELD_STOP ?? "").trim());

/**
 * Whether the harvest is holding the catalog source right now.
 *
 * Only the harvest counts. A person's Discover search or ICP match is a short
 * burst with somebody waiting on it, and blocking on it cost far more than the
 * overlap does.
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
  /** In band and reachable, but no upload inside the activity window. */
  stale: number;
  unreadable: number;
  errors: number;
};

export type HfIngestPayload = {
  hfIngest: true;
  target: number;
  countries: string[];
  live?: HfIngestLive;
  summary?: string;
  /**
   * The sample was fully written to `JobCandidate`.
   *
   * Only a complete sample is resumable: a kill in the middle of the insert
   * leaves a short list, and continuing it would silently browse fewer channels
   * than the target asked for. A run without this flag samples again.
   */
  sampled?: boolean;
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
    sampled: row.sampled === true,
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
    stale: 0,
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
 * A running harvest is not a reason any more: the ingest drops to
 * `HF_INGEST_SLOW_GAP_MS` while it runs instead of standing still, so refusing
 * the tick only cost a whole cron interval.
 *
 * The harvest pause switch is not a reason either. It is labelled "Pause
 * harvest" and stops the harvest slider; inheriting it here made the scheduled
 * ingest dead for as long as the harvest stayed parked, which is exactly when
 * the ingest has the instance to itself and should be running.
 *
 * What still stops the tick: the manual gate (no source, a run already in
 * flight) and the minimum gap after the previous run.
 */
export async function hfIngestSweepBlockedReason(now = new Date()): Promise<string | null> {
  if (!hfIngestCron()) return "The scheduled ingest is off.";
  const manual = await hfIngestBlockedReason();
  if (manual) return manual;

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
 * Dead is decided by the heartbeat, not by the run's own budget. The budget is
 * hours long on a large target, so a row killed one minute in used to stay
 * `RUNNING` — and block every later start — for the rest of it. A `RUNNING` row
 * with no write for `HEARTBEAT_STALE_MS` has no worker on it, whatever its size.
 */
export async function recoverStaleHfIngestRuns(now = new Date()): Promise<number> {
  const rows = await prisma.processingJob.findMany({
    where: { type: "INGEST_HF_CHANNELS", status: { in: ["QUEUED", "RUNNING"] } },
    select: { id: true, status: true, createdAt: true, updatedAt: true, bullJobId: true },
  });
  const stale = rows.filter((row) => isStaleByHeartbeat(row, HEARTBEAT_STALE_MS, now));
  const silentSince = new Date(now.getTime() - HEARTBEAT_STALE_MS);
  const queuedSince = new Date(now.getTime() - HARVEST_QUEUED_STALE_MS);
  let closed = 0;
  for (const row of stale) {
    /* Conditional on the row still being quiet. Reading and closing are two
       statements, and between them BullMQ's stall retry can wake the job up:
       an unconditional update would cancel a run that just started writing. */
    const result = await prisma.processingJob.updateMany({
      where:
        row.status === "QUEUED"
          ? { id: row.id, status: "QUEUED", createdAt: { lt: queuedSince } }
          : { id: row.id, status: "RUNNING", updatedAt: { lt: silentSince } },
      data: {
        status: "CANCELLED",
        completedAt: now,
        errorSummary: "Recovered: the worker stopped before this run finished.",
      },
    });
    /* It wrote in the meantime: a worker is on it, leave it alone. */
    if (result.count === 0) continue;
    closed += 1;
    await removeQueuedBullJob(row.bullJobId).catch(() => undefined);
    /* Nothing will resume this run any more: the process is gone and the row is
       closed. Its sample would sit in the table for good. */
    await clearHfCandidates(row.id).catch(() => undefined);
  }
  if (closed > 0) logger.warn("hf ingest stale runs recovered", { count: closed });
  return closed;
}

/**
 * Adopt the run a redeploy killed, the moment the worker boots.
 *
 * Waiting for BullMQ is what made a deploy cost ten minutes of silence. The job
 * stays locked for `lockDuration` (10 min) after the kill, and only then is it
 * declared stalled and re-run. Nothing about that wait is useful: the row says
 * which run was interrupted, the sample is on disk, and this worker is the only
 * one that can work it. So a boot resumes it directly.
 *
 * Re-queueing under a new BullMQ id is also how the old execution is disowned:
 * `runHfIngest` refuses to run a row whose `bullJobId` names someone else, so
 * the stalled retry that eventually fires finds itself obsolete and leaves
 * instead of crawling the same channels a second time.
 */
export async function resumeInterruptedIngest(): Promise<number> {
  const rows = await prisma.processingJob.findMany({
    where: { type: "INGEST_HF_CHANNELS", status: { in: ["QUEUED", "RUNNING"] } },
    select: { id: true, bullJobId: true },
  });
  let resumed = 0;
  for (const row of rows) {
    /* A copy still waiting in the queue would become a second run. The locked
       one cannot be removed — BullMQ still believes a worker holds it — so it is
       left to expire and be disowned by the identity check above. */
    await removeQueuedBullJob(row.bullJobId).catch(() => undefined);
    try {
      await enqueueProcessingJob(row.id);
      resumed += 1;
    } catch (error) {
      logger.error("hf ingest was not resumed", {
        jobId: row.id,
        message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
      });
    }
  }
  if (resumed > 0) logger.warn("hf ingest resumed after restart", { resumed });
  return resumed;
}

export type HfIngestOptions = {
  target?: number;
  /** Two-letter markets. Omitted (or empty) samples every `SLICE_COUNTRIES` market. */
  countries?: string[];
  userId?: string | null;
};

/**
 * A stopped run that still has channels to browse, if any.
 *
 * This is what makes an early stop recoverable. The row is terminal
 * (`PARTIALLY_COMPLETED`) but its sample is intact, so the work continues from
 * the first pending channel instead of a fresh draw — the difference between
 * resuming at the 10 456th channel and paying for an hour of sampling first.
 *
 * The requested size decides: same target, continue; a different size means the
 * operator changed their mind, so a new run is drawn instead. The markets are
 * compared the same way, because the sample carries the markets it was drawn
 * for. Without either, any resumable run wins.
 *
 * Only the five newest terminal rows are inspected: a stopped run that nobody
 * resumed for five runs' worth is not one worth continuing.
 */
export async function findResumableHfIngest(
  target?: number,
  countries?: string[],
): Promise<{ id: string; pending: number; target: number; bullJobId: string | null } | null> {
  const rows = await prisma.processingJob.findMany({
    where: { type: "INGEST_HF_CHANNELS", status: "PARTIALLY_COMPLETED" },
    orderBy: { createdAt: "desc" },
    take: 5,
    select: { id: true, payload: true, bullJobId: true },
  });
  const wantedMarkets = countries && countries.length > 0 ? [...countries].sort().join(",") : null;
  for (const row of rows) {
    const payload = readPayload(row.payload);
    /* A row that stopped before writing its sample has nothing to continue, and
       `sampled` is what tells a complete sample from a batch that never landed. */
    if (!payload || payload.sampled !== true) continue;
    if (target !== undefined && payload.target !== target) continue;
    if (wantedMarkets && [...payload.countries].sort().join(",") !== wantedMarkets) continue;
    const pending = await prisma.jobCandidate.count({
      where: { jobId: row.id, doneAt: null },
    });
    if (pending === 0) continue;
    return { id: row.id, pending, target: payload.target, bullJobId: row.bullJobId };
  }
  return null;
}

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

  /* An early stop left a sample behind: continue it rather than drawing a new
     one. The row is the same, so its counters and progress carry on, and the
     operator sees one run making progress instead of a series of fresh starts. */
  const resumable = await findResumableHfIngest(target, countries.length > 0 ? countries : undefined);
  if (resumable) {
    await removeQueuedBullJob(resumable.bullJobId).catch(() => undefined);
    await prisma.processingJob.update({
      where: { id: resumable.id },
      data: {
        status: "QUEUED",
        completedAt: null,
        errorSummary: null,
        cancelRequested: false,
      },
    });
    await enqueueProcessingJob(resumable.id);
    logger.info("hf ingest resumed from a stopped run", {
      processingJobId: resumable.id,
      target: resumable.target,
      pending: resumable.pending,
    });
    return resumable.id;
  }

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

const COUNTER_KEYS = [
  "kept",
  "duplicates",
  "outOfBand",
  "noContact",
  "stale",
  "unreadable",
  "errors",
  "checked",
] as const;

/** `live` = what this run settled before + this page, so a resume keeps its totals. */
function mergeCounters(live: HfIngestLive, base: HfIngestCounters, page: HfIngestCounters) {
  for (const key of COUNTER_KEYS) live[key] = base[key] + page[key];
}

function addCounters(into: HfIngestCounters, page: HfIngestCounters) {
  for (const key of COUNTER_KEYS) into[key] += page[key];
}

/**
 * Channels already in the catalog, read in batches: a 50,000-channel target
 * would otherwise be one `IN (...)` with 50,000 parameters, which is past what
 * Postgres will bind.
 */
async function existingChannelIds(ids: string[]): Promise<Set<string>> {
  const existing = new Set<string>();
  for (let index = 0; index < ids.length; index += EXISTING_CHUNK) {
    const rows = await prisma.creator.findMany({
      select: { youtubeChannelId: true },
      where: { youtubeChannelId: { in: ids.slice(index, index + EXISTING_CHUNK) } },
    });
    for (const row of rows) existing.add(row.youtubeChannelId);
  }
  return existing;
}

export async function runHfIngest(jobId: string, executionId?: string) {
  const job = await prisma.processingJob.findUnique({ where: { id: jobId } });
  if (!job) throw new Error("Hugging Face ingest job is missing");
  /* One execution at a time, decided by the row itself.
   *
   * A killed worker leaves its BullMQ job locked, and BullMQ re-runs it once when
   * the lock expires — ten minutes later, on top of the execution this worker
   * started at boot (`resumeInterruptedIngest`). Both would browse the same
   * channels twice. The row already points at the execution that owns it, so a
   * second one can tell it is late and leave. */
  if (executionId && job.bullJobId && job.bullJobId !== executionId) {
    logger.info("hf ingest execution superseded", {
      jobId,
      executionId,
      owner: job.bullJobId,
    });
    return;
  }
  if (!(await markRunning(jobId))) return;

  const payload = readPayload(job.payload);
  if (!payload) throw new Error("Hugging Face ingest payload is missing its target or markets");

  const availability = await hfIngestAvailability();
  if (!availability.available) {
    throw new Error(
      "No catalog source is configured. Set INVIDIOUS_INSTANCE or YOUTUBE_API_KEY on the server and restart the worker.",
    );
  }

  /* This function starts an execution, which may be a resume. The stale guard
     reads `startedAt`, so an hour-old row that resumes now has to look alive —
     otherwise the next recovery pass cancels it under the running worker. */
  await prisma.processingJob.update({ where: { id: jobId }, data: { startedAt: new Date() } });

  const live = emptyLive(payload.target);
  const startedAt = Date.now();
  const budgetMs = hfRunBudgetMs(payload.target, { msPerChannel: BUDGET_MS_PER_CHANNEL });
  /* Absolute, so a resumed run gets a fresh budget while each paged batch is
     handed only the time that is actually left. */
  const deadline = startedAt + budgetMs;
  const pages = hfMaxPages(payload.target);
  let lastWrite = 0;
  let sampled = 0;
  /* Set only by the opt-in hard stop (`HF_INGEST_YIELD_STOP`). */
  let yielded = false;
  let lastYieldCheck = 0;

  /* A resumed execution carries the counters of the one the redeploy killed.
     `settled` also says whether the sample was already taken, which decides
     between resuming the browse and reading the dataset again. */
  const settled = await readHfResumeState(jobId);
  const base = settled.counters;
  const resuming = payload.sampled === true && settled.total > 0;
  live.total = resuming ? settled.total : payload.target;
  mergeCounters(live, base, emptyCounters());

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
    resuming,
    pending: settled.pending,
  });

  /* The harvest reads the same instance, so this run slows down while it does
     instead of stopping. Checked at most every 10s: a query per candidate would
     cost more than the crawl it protects. */
  let harvestActive = false;
  const checkHarvest = async () => {
    if (yielded) return true;
    const nowTs = Date.now();
    if (nowTs - lastYieldCheck < 10_000) return harvestActive;
    lastYieldCheck = nowTs;
    harvestActive = await harvestHoldsSource();
    return harvestActive;
  };
  /* Read it once before the first call, and start the throttle window here:
     without this the first ten seconds run at full pace whatever is happening. */
  harvestActive = await harvestHoldsSource().catch(() => false);
  lastYieldCheck = Date.now();

  try {
    await throwIfCancelled(jobId);

    if (resuming) {
      logger.info("hf ingest resuming", {
        jobId,
        sampled: settled.total,
        pending: settled.pending,
        kept: base.kept,
      });
    } else {
      /* A sample that was cut short is not resumable: the batches that never
         landed are channels this run was meant to browse. Start it over, and
         drop the counters those rows had already produced so the totals are not
         counted twice. */
      if (settled.total > 0) {
        await clearHfCandidates(jobId);
        for (const key of COUNTER_KEYS) base[key] = 0;
        mergeCounters(live, base, emptyCounters());
      }

      const sample = await sampleHfChannels({
        target: payload.target,
        maxPages: pages,
        markets: payload.countries,
        shouldStop: async () => {
          if (await isCancelled(jobId)) return true;
          if (!STOP_FOR_HARVEST) return false;
          if (!(await checkHarvest())) return false;
          yielded = true;
          return true;
        },
        onProgress: (state) => {
          sampled = state.kept;
          void checkHarvest().catch(() => undefined);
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

      /* Written down before the first browse: a run killed by a redeploy must
         find its list, or it reads the dataset again and browses every channel
         it had already rejected. */
      await saveHfCandidates(jobId, sample.channels);
      payload.sampled = true;
      await prisma.processingJob.update({
        where: { id: jobId },
        data: { payload: { ...payload, live } },
      });
    }

    live.phase = "enrich";
    await publish("enrich", true);

    const client = await createCatalogClient(
      /* Slow down while the harvest is reading the same instance; take the
         normal pace back as soon as it releases it. */
      createCallPacer(fetch, () => (harvestActive ? SLOW_GAP_MS : CALL_GAP_MS)),
      { readCountry: false },
    );

    /* Page the sample instead of holding it whole: a 50,000-channel target would
       otherwise sit in memory before the first browse. Each settled candidate is
       written down as it lands, so a kill costs at most the page in flight, and
       the next execution starts from the first row that is still pending. */
    let stopped: HfStopReason = null;
    for (;;) {
      const batch = await readPendingHfCandidates(jobId, PENDING_PAGE);
      if (batch.length === 0) break;

      /* The deadline covers sampling and browsing together. Each page gets the
         time that is left, so a long sample cannot overrun the whole budget. */
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        stopped = "budget";
        break;
      }

      const { counters, stopped: pageStop } = await enrichHfCandidates({
        candidates: batch.map((row) => row.channel),
        existing: await existingChannelIds(batch.map((row) => row.channel.channelId)),
        client,
        commentVideos: COMMENT_VIDEOS,
        concurrency: CONCURRENCY,
        maxRunMs: remaining,
        beforeCandidate: () => throwIfCancelled(jobId),
        shouldStop: STOP_FOR_HARVEST
          ? async () => {
              if (!(await checkHarvest())) return false;
              yielded = true;
              return true;
            }
          : undefined,
        /* The row's position, never the page index: the loop restarts at zero on
           every page, and the wrong number settles somebody else's channel.
           A failed write is logged and skipped — losing one bookmark costs a
           re-browse, while throwing would fail a run that is otherwise healthy. */
        onCandidateDone: (index, outcome) =>
          markHfCandidateDone(jobId, batch[index].position, outcome).catch((error) => {
            logger.warn("hf ingest candidate write failed", {
              jobId,
              channelId: batch[index].channel.channelId,
              message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
            });
          }),
        /* The counters belong to the loop, not to this function's `live`. Adding
           the page onto `base` is what makes the card move *and* keeps the totals
           a resumed run opened with: without it, each throttled write sent
           `checked: 0, kept: 0` for the whole enrich phase. */
        onProgress: (pageCounters) => {
          mergeCounters(live, base, pageCounters);
          void checkHarvest().catch(() => undefined);
          return publish("enrich");
        },
      });

      addCounters(base, counters);
      mergeCounters(live, base, emptyCounters());
      if (pageStop) {
        stopped = pageStop;
        break;
      }
    }

    live.phase = "done";
    await publish("done", true);

    /* A stop is not a failure: what was browsed is stored, and the remaining
       candidates are left for a later run. The summary says which wall it hit. */
    const summary =
      `${live.kept} kept · ${live.checked} browsed · ${live.outOfBand} outside ` +
      `${MIN_CREATOR_SUBSCRIBERS}–${MAX_CREATOR_SUBSCRIBERS} · ${live.noContact} no usable contact · ` +
      `${live.stale} no upload in the last 6 months · ` +
      `${live.unreadable} unreadable · ${live.duplicates} already in the catalog · ${live.errors} errors` +
      (stopped === "quota"
        ? live.checked === 0
          ? " — stopped: the day's YouTube budget (YOUTUBE_DAILY_QUOTA) was already spent when this run started, so it browsed nothing. It resumes after midnight Pacific; switching the catalog source to Invidious in Settings removes the budget entirely."
          : " — stopped: the day's YouTube budget (YOUTUBE_DAILY_QUOTA) ran out during this run. It resumes after midnight Pacific; switching the catalog source to Invidious in Settings removes the budget entirely."
        : stopped === "rate-limit"
          ? " — stopped: the catalog source is rate-limiting; retry later."
          : stopped === "network"
            ? " — stopped: the catalog source stopped answering (timeouts or dropped connections); retry later."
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
  } finally {
    /* The sample exists so a *killed* execution can resume. Once the row is in
       an end state nothing reads it again, and the sweep runs every hour: a
       50,000-row sample left behind by each run would pile up without bound.
       A row still RUNNING means the process is being killed right now — that is
       exactly the sample the next execution needs, so it is left alone. */
    await dropSampleIfFinished(jobId, executionId);
  }
}

/**
 * Whether a finished row keeps its sample.
 *
 * A run that stopped with work left — budget, rate-limit, network — must keep
 * it: the next tick continues that list instead of drawing a fresh one, which is
 * what makes "the rest continues on the next run" true. It used to be cleared
 * here, so a 429 nine hours into a twelve-hour run threw away everything it had
 * not reached yet, and the next run re-sampled from scratch.
 *
 * A completed, cancelled or failed row has nothing left to browse, so its rows
 * go. So does a superseded execution's, decided by the caller.
 */
export function keepsHfSample(status: string): boolean {
  return status === "PARTIALLY_COMPLETED";
}

async function dropSampleIfFinished(jobId: string, executionId?: string) {
  const row = await prisma.processingJob.findUnique({
    where: { id: jobId },
    select: { status: true, bullJobId: true },
  });
  if (!row || row.status === "QUEUED" || row.status === "RUNNING") return;
  /* A superseded execution ends long after it stopped owning the row. Its
     "finished" must not delete the sample the current execution is browsing
     from — that would make the next resume start from nothing. */
  if (executionId && row.bullJobId && row.bullJobId !== executionId) return;
  if (keepsHfSample(row.status)) return;
  await clearHfCandidates(jobId).catch((error) => {
    logger.warn("hf ingest sample cleanup failed", {
      jobId,
      message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
    });
  });
}
