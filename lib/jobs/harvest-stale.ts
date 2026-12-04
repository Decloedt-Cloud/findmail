/**
 * Runs the worker abandoned.
 *
 * A harvest run is a row in Postgres and a BullMQ job. When the container is
 * rebuilt or killed mid-run, the row stays `RUNNING` and BullMQ never retries it
 * (`attempts: 1`). Every later tick then reads "a harvest run is already queued
 * or running" and the sweep stops for good — the Start button included.
 *
 * This decides, from timestamps only, whether a row is a run still in flight or
 * a corpse. Pure: no prisma, no clock of its own.
 */

/** A run may not exceed the worker's own cap; past it, nothing is running it. */
export const HARVEST_STALE_GRACE_MS = 5 * 60 * 1000;
/** The worker is woken immediately, so a queued slice this old was never picked. */
export const HARVEST_QUEUED_STALE_MS = 15 * 60 * 1000;

export type HarvestJobClock = {
  status: string;
  /** Set when the worker started the run. */
  startedAt: Date | null;
  createdAt: Date;
};

/**
 * True when a `QUEUED` / `RUNNING` harvest row can no longer be a live run.
 *
 * `maxRunMs` is the run cap from `harvest-icp.ts`, passed in so this module does
 * not import the worker (which would be a cycle).
 */
export function isStaleHarvestRun(job: HarvestJobClock, maxRunMs: number, now = new Date()): boolean {
  if (job.status === "RUNNING") {
    const startedAt = job.startedAt ?? job.createdAt;
    return now.getTime() - startedAt.getTime() > maxRunMs + HARVEST_STALE_GRACE_MS;
  }
  if (job.status === "QUEUED") {
    return now.getTime() - job.createdAt.getTime() > HARVEST_QUEUED_STALE_MS;
  }
  return false;
}
