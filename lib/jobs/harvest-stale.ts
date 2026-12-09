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

/**
 * How long a row may go without a single write before nothing can be running it.
 *
 * A budget-derived deadline answers the wrong question. A 5,000-channel ingest
 * is allowed four and a half hours, so a worker killed one minute in left the
 * row `RUNNING` and the card frozen for that whole time — no Start, no cron,
 * nothing to see. The heartbeat asks the only question that matters: is anyone
 * still writing to this row?
 *
 * The window has to clear three legitimate pauses, and it is set above all of
 * them:
 *
 *   - one datasets page retries for 10 min before it gives up
 *     (`PAGE_BUDGET_MS` in `lib/hf/sample.ts`), and the sampler writes nothing
 *     while it waits;
 *   - the contact crawl of one channel is bounded at 10 pages × 10 s;
 *   - BullMQ declares a job stalled after `lockDuration` (10 min in
 *     `worker/index.ts`) and re-runs it once. Recovery must not close the row
 *     before that retry has had the chance to resume the saved sample.
 */
export const HEARTBEAT_STALE_MS = 20 * 60 * 1000;

export type HarvestJobClock = {
  status: string;
  /** Set when the worker started the run. */
  startedAt: Date | null;
  createdAt: Date;
};

/** The timestamps the heartbeat needs: a status, a start, and the last write. */
export type HeartbeatClock = {
  status: string;
  createdAt: Date;
  /** Refreshed by Prisma on every update — this is the run's pulse. */
  updatedAt: Date;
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

/**
 * True when no worker has touched the row for `outsideMs`.
 *
 * The alternative to a budget: a run that writes its progress is alive whatever
 * its size, and one that has gone quiet is dead whatever the clock says. A
 * `QUEUED` row keeps its own rule — it has nothing to write yet, so the wait is
 * measured from `createdAt`.
 */
export function isStaleByHeartbeat(job: HeartbeatClock, outsideMs: number, now = new Date()): boolean {
  if (job.status === "RUNNING") {
    return now.getTime() - job.updatedAt.getTime() > Math.max(1, outsideMs);
  }
  if (job.status === "QUEUED") {
    /* Measured from `updatedAt`, not `createdAt`. `enqueueProcessingJob` stamps
       the row (it writes `bullJobId` before adding), so a freshly queued row is
       recent whatever its age. Measuring from `createdAt` cancelled a run the
       operator had just re-queued by hand — the row was hours old and the first
       dashboard poll called it a corpse. */
    return now.getTime() - job.updatedAt.getTime() > HARVEST_QUEUED_STALE_MS;
  }
  return false;
}
