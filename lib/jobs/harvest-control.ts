/**
 * Operator control for the continuous ICP harvest: pause it, resume it, or take
 * a slice right now. The scheduler in the worker keeps running either way — the
 * pause is a row in `AppSetting`, so it survives a worker restart and needs no
 * redeploy.
 */
import { ApiError } from "@/lib/api";
import { audit } from "@/lib/audit";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { removeQueuedBullJob } from "@/lib/jobs/queue";
import {
  clearHarvestCooldown,
  ensureHarvestIcpJob,
  harvestBlockedReason,
  harvestCooldownUntil,
  isHarvestPaused,
  recoverStaleHarvestRuns,
  setHarvestPaused,
} from "@/lib/jobs/harvest-icp";
import { invidiousInstance } from "@/lib/youtube/invidious";

export type HarvestActiveRun = {
  id: string;
  name: string;
  status: string;
  progress: number;
  checked: number;
  total: number;
  kept: number;
};

export type HarvestLastRun = {
  id: string;
  name: string;
  status: string;
  checked: number;
  kept: number;
  errors: number;
  completedAt: string | null;
};

export type HarvestControlState = {
  /** The operator's switch — independent of whether a run is in flight. */
  paused: boolean;
  /** INVIDIOUS_INSTANCE is set, so a run is possible at all. */
  available: boolean;
  /** A 429 / 503 cooldown is active until this instant. */
  cooldownUntil: string | null;
  /** Why nothing can start right now, or null when the next tick will queue one. */
  blockedReason: string | null;
  activeRun: HarvestActiveRun | null;
  lastRun: HarvestLastRun | null;
};

async function readActiveRun(): Promise<HarvestActiveRun | null> {
  const job = await prisma.processingJob.findFirst({
    where: { type: "HARVEST_ICP_CHANNELS", status: { in: ["QUEUED", "RUNNING"] } },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      name: true,
      status: true,
      progress: true,
      processedRecords: true,
      totalRecords: true,
      successCount: true,
    },
  });
  if (!job) return null;
  return {
    id: job.id,
    name: job.name,
    status: job.status,
    progress: job.progress,
    checked: job.processedRecords,
    total: job.totalRecords,
    kept: job.successCount,
  };
}

async function readLastRun(): Promise<HarvestLastRun | null> {
  const job = await prisma.processingJob.findFirst({
    where: { type: "HARVEST_ICP_CHANNELS", status: { notIn: ["QUEUED", "RUNNING"] } },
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

export async function harvestControlState(): Promise<HarvestControlState> {
  const available = Boolean(invidiousInstance(process.env.INVIDIOUS_INSTANCE));
  /* Read the state through the same recovery the scheduler runs, so the card
     stops reporting a run that no worker is executing. */
  await recoverStaleHarvestRuns().catch((error) => {
    logger.warn("harvest stale recovery skipped", {
      message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
    });
  });
  const [paused, cooldown, activeRun, lastRun] = await Promise.all([
    isHarvestPaused(),
    harvestCooldownUntil(),
    readActiveRun(),
    readLastRun(),
  ]);
  /* `harvestBlockedReason` re-reads paused/cooldown/active on purpose: this is a
     status read, and a stale snapshot would let the button promise a run it
     cannot start. */
  const blockedReason = await harvestBlockedReason();
  return {
    paused,
    available,
    cooldownUntil: cooldown > Date.now() ? new Date(cooldown).toISOString() : null,
    blockedReason: paused ? null : blockedReason,
    activeRun,
    lastRun,
  };
}

/**
 * Stop the sweep. A run in flight is cancelled rather than left to finish: the
 * loop checks for cancellation between channels, so it stops within seconds.
 */
export async function pauseHarvest(userId: string): Promise<HarvestControlState> {
  await setHarvestPaused(true);
  const active = await prisma.processingJob.findMany({
    where: { type: "HARVEST_ICP_CHANNELS", status: { in: ["QUEUED", "RUNNING"] } },
    select: { id: true, bullJobId: true },
  });
  for (const job of active) {
    await prisma.processingJob.update({
      where: { id: job.id },
      data: {
        cancelRequested: true,
        status: "CANCELLED",
        completedAt: new Date(),
        errorSummary: "Paused from the dashboard.",
      },
    });
    await removeQueuedBullJob(job.bullJobId);
  }
  await audit(userId, "harvest.pause", "appSetting", undefined, { cancelledRuns: active.length });
  logger.info("harvest paused", { cancelledRuns: active.length });
  return harvestControlState();
}

/**
 * Resume the sweep and take a slice now instead of waiting for the next tick.
 * When the run cannot start (cooldown, a user job in the way), the state comes
 * back with the reason and the scheduler picks it up later.
 */
export async function resumeHarvest(userId: string): Promise<HarvestControlState & { queuedJobId: string | null }> {
  if (!invidiousInstance(process.env.INVIDIOUS_INSTANCE)) {
    throw new ApiError(
      400,
      "Invidious is not configured. Set INVIDIOUS_INSTANCE on the server and restart the worker.",
    );
  }
  await setHarvestPaused(false);
  /* The button must never look like it did nothing: when the sweep cannot start,
     the reason travels back with the state and the card prints it. */
  const blocked = await harvestBlockedReason();
  const queuedJobId = blocked ? null : await ensureHarvestIcpJob();
  if (blocked) logger.info("harvest manual start refused", { reason: blocked });
  await audit(userId, "harvest.resume", "appSetting", undefined, { queued: Boolean(queuedJobId), blocked });
  logger.info("harvest resumed", { queuedJobId });
  return { ...(await harvestControlState()), queuedJobId };
}

/**
 * Lift a rate-limit cooldown and take a slice straight away.
 *
 * The cooldown is a 20-minute hold after a 429, and an operator who has just
 * checked that the instance answers should not have to wait it out. The clear is
 * audited; the queue goes through the same gate as `start`, so a second blocker
 * (a run in flight, a user job) still holds it back and is reported.
 */
export async function clearCooldownAndStartHarvest(
  userId: string,
): Promise<HarvestControlState & { queuedJobId: string | null }> {
  if (!invidiousInstance(process.env.INVIDIOUS_INSTANCE)) {
    throw new ApiError(
      400,
      "Invidious is not configured. Set INVIDIOUS_INSTANCE on the server and restart the worker.",
    );
  }
  await clearHarvestCooldown();
  await audit(userId, "harvest.clear-cooldown", "appSetting");
  return resumeHarvest(userId);
}
