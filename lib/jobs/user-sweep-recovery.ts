import { prisma } from "@/lib/db";
import { isStaleHarvestRun } from "@/lib/jobs/harvest-stale";
import { removeQueuedBullJob } from "@/lib/jobs/queue";
import { SWEEP_OPEN_STATUSES, USER_SWEEP_TYPES } from "@/lib/jobs/sweep-types";
import { logger } from "@/lib/logger";

/**
 * Close the Discover searches and ICP matches a killed worker left behind.
 *
 * Same hazard the harvest and the ingest already guard against, and it was the
 * one left open: these jobs run with `attempts: 1`, so BullMQ never retries one,
 * and the row stays `RUNNING` for good. Every later gate then reads "a match is
 * running" — the harvest never starts, the ingest waits the match out and then
 * yields, and the dashboard keeps saying it is waiting for a job nobody runs.
 *
 * The deadline is generous on purpose. A match's own ceilings are 90 s for the
 * live search and 5 min for the reads, so a row this old has no worker moving
 * it; two hours cannot close a healthy run.
 */
export const USER_SWEEP_MAX_RUN_MS = 2 * 60 * 60 * 1000;

export async function recoverStaleUserSweeps(now = new Date()): Promise<number> {
  const rows = await prisma.processingJob.findMany({
    where: { type: { in: USER_SWEEP_TYPES }, status: { in: SWEEP_OPEN_STATUSES } },
    select: { id: true, status: true, startedAt: true, createdAt: true, bullJobId: true },
  });
  const stale = rows.filter((row) => isStaleHarvestRun(row, USER_SWEEP_MAX_RUN_MS, now));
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
  if (stale.length > 0) logger.warn("user sweep stale runs recovered", { count: stale.length });
  return stale.length;
}
