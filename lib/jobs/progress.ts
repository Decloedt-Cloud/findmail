import { prisma } from "@/lib/db";
import { progressPercent, resolveCompletionStatus } from "@/lib/jobs/state";

export class JobCancelled extends Error {
  constructor() {
    super("Job cancelled");
    this.name = "JobCancelled";
  }
}

export async function isCancelled(jobId: string) {
  const job = await prisma.processingJob.findUnique({
    where: { id: jobId },
    select: { cancelRequested: true, status: true },
  });
  return !job || job.cancelRequested || job.status === "CANCELLED";
}

/** Stops a running loop. Callers catch `JobCancelled` and leave the job cancelled. */
export async function throwIfCancelled(jobId: string) {
  if (await isCancelled(jobId)) throw new JobCancelled();
}

export async function markRunning(jobId: string) {
  const job = await prisma.processingJob.findUnique({ where: { id: jobId } });
  if (!job) return false;
  if (job.status === "COMPLETED" || job.status === "CANCELLED") return false;
  if (job.cancelRequested && job.status === "QUEUED") {
    await prisma.processingJob.update({
      where: { id: jobId },
      data: { status: "CANCELLED", completedAt: new Date(), progress: job.progress },
    });
    return false;
  }
  await prisma.processingJob.update({
    where: { id: jobId },
    data: { status: "RUNNING", startedAt: job.startedAt ?? new Date() },
  });
  return true;
}

export async function recordJobError(jobId: string, message: string, recordKey?: string, retryable = false) {
  await prisma.jobError.create({
    data: { jobId, message: message.slice(0, 800), recordKey, retryable },
  });
}

export async function refreshJobCounts(jobId: string, extra?: { noEmail?: number; duplicates?: number; errorSummary?: string | null }) {
  const job = await prisma.processingJob.findUnique({ where: { id: jobId } });
  if (!job) return;
  const items = await prisma.jobItem.groupBy({
    by: ["status"],
    where: { jobId },
    _count: { _all: true },
  });
  const count = (status: string) => items.find((item) => item.status === status)?._count._all ?? 0;
  const success = count("COMPLETED");
  const failed = count("FAILED");
  const processed = success + failed + count("CANCELLED");
  const total = Math.max(job.totalRecords, items.reduce((sum, item) => sum + item._count._all, 0));
  const cancel = job.cancelRequested;
  const status = resolveCompletionStatus({ cancelRequested: cancel, success, failed });
  await prisma.processingJob.update({
    where: { id: jobId },
    data: {
      status,
      progress: progressPercent(processed, total),
      processedRecords: processed,
      successCount: success,
      failureCount: failed,
      totalRecords: total,
      noEmailCount: extra?.noEmail ?? job.noEmailCount,
      duplicatesPrevented: extra?.duplicates ?? job.duplicatesPrevented,
      errorSummary: extra?.errorSummary === undefined ? job.errorSummary : extra.errorSummary,
      completedAt: new Date(),
    },
  });
  return status;
}

/** The four counters the job page shows beside the progress bar. */
export type JobCounters = {
  /** Rows saved as a creator. */
  imported: number;
  failed: number;
  duplicates: number;
  /** Saved channels with no address to write to. */
  noEmail: number;
};

export async function updateProgress(jobId: string, processed: number, total: number, counters?: JobCounters) {
  await prisma.processingJob.update({
    where: { id: jobId },
    data: {
      processedRecords: processed,
      totalRecords: total,
      progress: progressPercent(processed, total),
      /* Written in the same statement, so a live import shows its counters as it
         goes instead of leaving every tile at zero until the run ends. */
      ...(counters
        ? {
            successCount: counters.imported,
            failureCount: counters.failed,
            duplicatesPrevented: counters.duplicates,
            noEmailCount: counters.noEmail,
          }
        : {}),
    },
  });
}
