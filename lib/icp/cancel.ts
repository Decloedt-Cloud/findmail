import { prisma } from "@/lib/db";
import { removeQueuedBullJob } from "@/lib/jobs/queue";
import { snapshotRequestId } from "@/lib/icp/request-snapshot";

/**
 * Stop one request's channel search.
 *
 * The advertiser opened the search from Wayo Ads and no longer wants to wait for
 * it: a YouTube sweep can take minutes, and a screen that only offers "wait" is a
 * screen with no way out. Cancelling is the same road the job page takes — the
 * processing job is flagged `cancelRequested`, the run notices between steps, and
 * the profile stops reporting QUEUED/RUNNING — but scoped to the request that
 * asked, so another request's search on the same onboarding is untouched.
 *
 * A search that already finished is left alone: its channels are what the
 * advertiser reads, and "stop" must never delete a result. Cancelling twice is
 * therefore safe — the second call reports the settled status.
 */
export async function cancelWayoIcpSearch(input: { onboardingId: string; requestId: string }) {
  const rows = await prisma.brandIcp.findMany({
    where: { wayoOnboardingId: input.onboardingId },
    orderBy: { createdAt: "desc" },
    select: { id: true, status: true, snapshot: true, processingJobId: true },
  });
  const brand = rows.find((row) => snapshotRequestId(row.snapshot) === input.requestId) ?? null;
  if (!brand) return { id: null, status: "MISSING", cancelled: false as const };

  if (brand.status !== "QUEUED" && brand.status !== "RUNNING") {
    return { id: brand.id, status: brand.status, cancelled: false as const };
  }

  const claimed = await prisma.brandIcp.updateMany({
    where: { id: brand.id, status: { in: ["QUEUED", "RUNNING"] } },
    data: { status: "CANCELLED" },
  });
  /* Another click, or the run finishing, got there first. Report the row as it
     now stands rather than claiming a cancel this call did not perform. */
  if (claimed.count === 0) {
    const current = await prisma.brandIcp.findUnique({
      where: { id: brand.id },
      select: { status: true },
    });
    return { id: brand.id, status: current?.status ?? brand.status, cancelled: false as const };
  }

  if (brand.processingJobId) {
    const job = await prisma.processingJob.findUnique({
      where: { id: brand.processingJobId },
      select: { bullJobId: true },
    });
    await prisma.processingJob.updateMany({
      where: { id: brand.processingJobId, status: { in: ["QUEUED", "RUNNING"] } },
      data: { cancelRequested: true, status: "CANCELLED", completedAt: new Date() },
    });
    await prisma.searchJob.updateMany({
      where: { processingJobId: brand.processingJobId },
      data: { cancelRequested: true, status: "CANCELLED", completedAt: new Date() },
    });
    await removeQueuedBullJob(job?.bullJobId ?? null);
  }

  return { id: brand.id, status: "CANCELLED", cancelled: true as const };
}
