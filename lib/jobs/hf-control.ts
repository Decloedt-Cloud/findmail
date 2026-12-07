/**
 * Operator control for the on-demand Hugging Face ingest.
 *
 * Unlike the harvest, nothing schedules it: the dataset is a snapshot of ids,
 * so a cron would spend the catalog source's rate limit for no new inventory.
 * The card and the CLI both go through this module, and the state read closes a
 * run a killed worker left behind before it reports one.
 */

import { ApiError } from "@/lib/api";
import { audit } from "@/lib/audit";
import { prisma } from "@/lib/db";
import {
  HF_INGEST_MAX_TARGET,
  hfIngestAvailability,
  hfIngestBlockedReason,
  hfIngestCron,
  hfIngestLivePhase,
  hfIngestMsPerChannel,
  hfIngestSweepBlockedReason,
  queueHfIngest,
  readHfIngestTarget,
  recoverStaleHfIngestRuns,
  writeHfIngestTarget,
  type HfIngestOptions,
} from "@/lib/jobs/hf-ingest";
import { removeQueuedBullJob } from "@/lib/jobs/queue";
import { logger } from "@/lib/logger";

export type HfIngestActiveRun = {
  id: string;
  name: string;
  status: string;
  progress: number;
  /** What the run is doing: collecting ids, browsing them, or finishing. */
  phase: "sample" | "enrich" | "done" | null;
  checked: number;
  total: number;
  kept: number;
};

export type HfIngestLastRun = {
  id: string;
  name: string;
  status: string;
  checked: number;
  kept: number;
  errors: number;
  completedAt: string | null;
};

export type HfIngestState = {
  /** A catalog source is configured, so a run is possible at all. */
  available: boolean;
  /** Which source the run would read: `invidious` or `youtube`. */
  source: "invidious" | "youtube" | null;
  /** Whether the worker repeats the run, and on which cron (`off` clears it). */
  schedule: { enabled: boolean; cron: string | null };
  /** Channels the next run asks for — the operator's choice from this card. */
  target: number;
  /** Upper bound the field accepts, so the card and the API agree. */
  maxTarget: number;
  /**
   * Floor milliseconds one channel costs at this install's pacing (the paced
   * calls only). The field turns it into "about N minutes" while typing, so the
   * page never guesses a pace different from the worker's.
   */
  msPerChannel: number;
  /** Why the next scheduled run would not start now, or null when one will. */
  blockedReason: string | null;
  activeRun: HfIngestActiveRun | null;
  lastRun: HfIngestLastRun | null;
};

async function readActiveRun(): Promise<HfIngestActiveRun | null> {
  const job = await prisma.processingJob.findFirst({
    where: { type: "INGEST_HF_CHANNELS", status: { in: ["QUEUED", "RUNNING"] } },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      name: true,
      status: true,
      progress: true,
      processedRecords: true,
      totalRecords: true,
      successCount: true,
      payload: true,
    },
  });
  if (!job) return null;
  return {
    id: job.id,
    name: job.name,
    status: job.status,
    progress: job.progress,
    phase: hfIngestLivePhase(job.payload),
    checked: job.processedRecords,
    total: job.totalRecords,
    kept: job.successCount,
  };
}

async function readLastRun(): Promise<HfIngestLastRun | null> {
  const job = await prisma.processingJob.findFirst({
    where: { type: "INGEST_HF_CHANNELS", status: { notIn: ["QUEUED", "RUNNING"] } },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      name: true,
      status: true,
      processedRecords: true,
      successCount: true,
      failureCount: true,
      completedAt: true,
    },
  });
  if (!job) return null;
  return {
    id: job.id,
    name: job.name,
    status: job.status,
    checked: job.processedRecords,
    kept: job.successCount,
    errors: job.failureCount,
    completedAt: job.completedAt?.toISOString() ?? null,
  };
}

export async function hfIngestState(): Promise<HfIngestState> {
  /* Read through the same recovery the start path runs, so the card never
     reports a run that no worker is executing. */
  await recoverStaleHfIngestRuns().catch((error) => {
    logger.warn("hf ingest stale recovery skipped", {
      message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
    });
  });
  const [availability, activeRun, lastRun, target] = await Promise.all([
    hfIngestAvailability(),
    readActiveRun(),
    readLastRun(),
    readHfIngestTarget(),
  ]);
  /* The scheduler's own gate, not the manual one: the card must explain why the
     next tick will pass, which is a different question from why a button is
     refused (the harvest and a user job only hold back the sweep). */
  const cron = hfIngestCron();
  const blockedReason =
    availability.available && cron ? await hfIngestSweepBlockedReason() : null;
  return {
    available: availability.available,
    source: availability.source,
    schedule: { enabled: Boolean(cron), cron },
    target,
    maxTarget: HF_INGEST_MAX_TARGET,
    msPerChannel: hfIngestMsPerChannel(),
    blockedReason,
    activeRun,
    lastRun,
  };
}

/**
 * Save the size of the next run. The scheduler reads the same row, so one field
 * decides both the tick and the button — no second constant to drift.
 */
export async function setHfIngestTarget(
  userId: string,
  target: unknown,
): Promise<HfIngestState> {
  const saved = await writeHfIngestTarget(target);
  await audit(userId, "hfIngest.set-target", "appSetting", undefined, { target: saved });
  return hfIngestState();
}

/**
 * Queue a run now. When it cannot start, the reason travels back with the
 * state and the card prints it beside the button instead of silently doing
 * nothing.
 */
export async function startHfIngest(
  userId: string,
  options: HfIngestOptions = {},
): Promise<HfIngestState & { queuedJobId: string | null }> {
  const availability = await hfIngestAvailability();
  if (!availability.available) {
    throw new ApiError(
      400,
      "No catalog source is configured. Set INVIDIOUS_INSTANCE or YOUTUBE_API_KEY on the server and restart the worker.",
    );
  }
  /* Close a run a killed worker left behind before deciding it is in the way. */
  await recoverStaleHfIngestRuns().catch((error) => {
    logger.warn("hf ingest stale recovery skipped", {
      message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
    });
  });
  const blocked = await hfIngestBlockedReason();
  const queuedJobId = blocked ? null : await queueHfIngest({ ...options, userId });
  if (blocked) logger.info("hf ingest manual start refused", { reason: blocked });
  await audit(userId, "hfIngest.start", "processingJob", queuedJobId ?? undefined, {
    queued: Boolean(queuedJobId),
    blocked,
  });
  logger.info("hf ingest start requested", { queuedJobId });
  return { ...(await hfIngestState()), queuedJobId };
}

/**
 * Stop a run in flight. The enrich loop checks for cancellation between
 * candidates, so it stops within seconds and keeps what was already stored.
 */
export async function cancelHfIngest(userId: string): Promise<HfIngestState> {
  const active = await prisma.processingJob.findMany({
    where: { type: "INGEST_HF_CHANNELS", status: { in: ["QUEUED", "RUNNING"] } },
    select: { id: true, bullJobId: true },
  });
  for (const job of active) {
    await prisma.processingJob.update({
      where: { id: job.id },
      data: {
        cancelRequested: true,
        status: "CANCELLED",
        completedAt: new Date(),
        errorSummary: "Cancelled from the dashboard.",
      },
    });
    await removeQueuedBullJob(job.bullJobId);
  }
  await audit(userId, "hfIngest.cancel", "processingJob", undefined, { cancelledRuns: active.length });
  logger.info("hf ingest cancelled by operator", { cancelledRuns: active.length });
  return hfIngestState();
}
