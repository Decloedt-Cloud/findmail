import { prisma } from "@/lib/db";
import { clearHfCandidates } from "@/lib/jobs/hf-candidates";
import { failIcpMatchForJob } from "@/lib/icp/fail";
import { logger } from "@/lib/logger";

/**
 * What to do when BullMQ reports a job failed.
 *
 * This used to be three lines inside the worker's `failed` handler, and it had
 * one hole: it wrote the failure onto the `ProcessingJob` row without asking
 * whether the failure concerned *that* row's current execution.
 *
 * A long job (an ingest, a harvest) is a Postgres row plus a BullMQ job, and a
 * redeploy kills the worker without telling BullMQ. The job stays locked until
 * `lockDuration` expires, then BullMQ declares it stalled and re-runs it once
 * (`maxStalledCount`). A second redeploy during that retry exhausts the
 * allowance and fails the job outright — "job stalled more than allowable
 * limit". That failure belongs to an execution that no longer exists, but the
 * handler stamped `FAILED` on the row anyway, so a healthy run was reported dead
 * mid-browse (and a Start press looked legitimate again).
 *
 * The row tells us who is working it: `bullJobId` is rewritten by every enqueue.
 * A failure arriving with any other id is a ghost, and it is dropped here.
 */

export type JobFailure = {
  processingJobId: string;
  /** The BullMQ id of the execution that failed. */
  bullJobId: string | null;
  attemptsMade: number;
  maxAttempts: number;
};

export type FailureOutcome = "superseded" | "failed" | "retry";

export async function recordJobFailure(failure: JobFailure, message: string): Promise<FailureOutcome> {
  const row = await prisma.processingJob.findUnique({
    where: { id: failure.processingJobId },
    select: { id: true, type: true, bullJobId: true },
  });
  /* No row: somebody removed it, or the id never existed. Nothing to close. */
  if (!row) return "superseded";

  /* Another execution owns this row now — this failure is history. */
  if (row.bullJobId && failure.bullJobId && row.bullJobId !== failure.bullJobId) {
    logger.info("job failed but was superseded", {
      processingJobId: row.id,
      bullJobId: failure.bullJobId,
      owner: row.bullJobId,
      message: message.slice(0, 300),
    });
    return "superseded";
  }

  if (failure.attemptsMade < failure.maxAttempts) {
    await prisma.processingJob.updateMany({
      where: { id: row.id },
      data: { retryCount: failure.attemptsMade },
    });
    return "retry";
  }

  await prisma.processingJob.updateMany({
    where: { id: row.id, status: { in: ["QUEUED", "RUNNING"] } },
    data: {
      status: "FAILED",
      errorSummary: message.slice(0, 800),
      completedAt: new Date(),
      retryCount: failure.attemptsMade,
    },
  });
  logger.error("job failed", {
    processingJobId: row.id,
    attempts: failure.attemptsMade,
    message: message.slice(0, 300),
  });

  /* The profile a match was filling, so the advertiser's page stops waiting. */
  await failIcpMatchForJob(row.id, message).catch((error) => {
    logger.error("icp match was not closed", {
      message: error instanceof Error ? error.message : "unknown",
    });
  });

  /* A failed ingest is over: nothing resumes it, and its sample would sit in
     `JobCandidate` for good. */
  if (row.type === "INGEST_HF_CHANNELS") {
    await clearHfCandidates(row.id).catch(() => undefined);
  }
  return "failed";
}
