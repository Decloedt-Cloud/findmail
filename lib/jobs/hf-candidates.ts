import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { emptyCounters, type HfCandidateOutcome, type HfIngestCounters } from "@/lib/hf/enrich";
import type { HfChannel } from "@/lib/hf/sample";

/**
 * The durable list of channels a Hugging Face ingest sampled.
 *
 * The run is a Postgres row plus a BullMQ job, and the worker is killed ten
 * seconds into a redeploy while an ingest lasts hours. What survives such a
 * kill is whatever was already written, so the sample itself has to be written:
 * without it a restarted run re-reads the dataset and re-browses every channel
 * it had already settled — including the ones it rejected, which are the
 * majority and the expensive part.
 *
 * Each settled candidate records *how* it ended, not just that it ended. A
 * resumed run therefore rebuilds its counters from the table and keeps counting
 * where it stopped, instead of opening with "0 kept · 0 browsed".
 */

/** Rows per insert. One statement per batch keeps the write off the critical path. */
const INSERT_BATCH = 1_000;

/** How a settled candidate maps onto the counter it belongs to. */
const OUTCOME_COUNTER: Record<HfCandidateOutcome, keyof HfIngestCounters> = {
  kept: "kept",
  duplicate: "duplicates",
  outOfBand: "outOfBand",
  noContact: "noContact",
  stale: "stale",
  unreadable: "unreadable",
  error: "errors",
};

export type HfResumeState = {
  /** Channels this run sampled, ever. Zero means it has not sampled yet. */
  total: number;
  /** Channels still to browse. Zero with `total` above means the run is done. */
  pending: number;
  /** Counters rebuilt from the settled rows, so a resumed run continues them. */
  counters: HfIngestCounters;
};

/** The counters a set of settled rows adds up to. Pure, so it is easy to check. */
export function countersFromOutcomes(rows: { outcome: string | null; count: number }[]): HfIngestCounters {
  const counters = emptyCounters();
  for (const row of rows) {
    counters.checked += row.count;
    /* A row with no outcome was settled before this column existed; it still
       counts as browsed, it just cannot say which bucket it belonged to. */
    const key = row.outcome ? OUTCOME_COUNTER[row.outcome as HfCandidateOutcome] : undefined;
    if (key) counters[key] += row.count;
  }
  return counters;
}

/** Write the sample down before a single channel is browsed. */
export async function saveHfCandidates(jobId: string, channels: HfChannel[]): Promise<void> {
  for (let index = 0; index < channels.length; index += INSERT_BATCH) {
    const slice = channels.slice(index, index + INSERT_BATCH);
    await prisma.jobCandidate.createMany({
      data: slice.map((channel, offset) => ({
        jobId,
        position: index + offset,
        channelId: channel.channelId,
        data: channel as unknown as Prisma.InputJsonValue,
      })),
      skipDuplicates: true,
    });
  }
}

/**
 * Forget a sample that was never finished.
 *
 * `saveHfCandidates` writes in batches, so a kill in the middle leaves half a
 * sample behind. That sample is not resumable — it is missing candidates the
 * run had every right to browse — so the caller clears it and samples again
 * rather than silently continuing with a short list.
 */
export async function clearHfCandidates(jobId: string): Promise<void> {
  await prisma.jobCandidate.deleteMany({ where: { jobId } });
}

/** What this run has sampled so far, and what is left of it. */
export async function readHfResumeState(jobId: string): Promise<HfResumeState> {
  const [total, pending, settled] = await Promise.all([
    prisma.jobCandidate.count({ where: { jobId } }),
    prisma.jobCandidate.count({ where: { jobId, doneAt: null } }),
    prisma.jobCandidate.groupBy({
      by: ["outcome"],
      where: { jobId, doneAt: { not: null } },
      _count: { _all: true },
    }),
  ]);
  return {
    total,
    pending,
    counters: countersFromOutcomes(
      settled.map((row) => ({ outcome: row.outcome, count: row._count._all })),
    ),
  };
}

/**
 * The next candidates to browse, in the order they were sampled.
 *
 * Paged rather than read whole: a 50,000-channel run would otherwise hold every
 * row in memory before browsing the first one.
 */
export async function readPendingHfCandidates(
  jobId: string,
  take: number,
): Promise<{ position: number; channel: HfChannel }[]> {
  const rows = await prisma.jobCandidate.findMany({
    where: { jobId, doneAt: null },
    orderBy: { position: "asc" },
    take,
    select: { position: true, data: true },
  });
  return rows.map((row) => ({ position: row.position, channel: row.data as unknown as HfChannel }));
}

/**
 * Record that one candidate is settled.
 *
 * The position comes from the row, never from the loop's own index: the loop
 * sees a page of the sample, and its index restarts at zero on every page.
 */
export async function markHfCandidateDone(
  jobId: string,
  position: number,
  outcome: HfCandidateOutcome,
): Promise<void> {
  await prisma.jobCandidate.updateMany({
    where: { jobId, position },
    data: { doneAt: new Date(), outcome },
  });
}
