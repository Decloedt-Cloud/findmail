import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";

export type VerificationOutcomeSummary = {
  verified: number;
  invalid: number;
  unknown: number;
  needsReview: number;
  notFound: number;
  creatorsDropped: number;
};

export function emptyVerificationOutcomeSummary(): VerificationOutcomeSummary {
  return {
    verified: 0,
    invalid: 0,
    unknown: 0,
    needsReview: 0,
    notFound: 0,
    creatorsDropped: 0,
  };
}

export function tallyVerificationResult(
  summary: VerificationOutcomeSummary,
  result: { status?: string; creatorDropped?: boolean } | null | undefined,
) {
  const status = result?.status;
  if (status === "VERIFIED") summary.verified += 1;
  else if (status === "INVALID") summary.invalid += 1;
  else if (status === "UNKNOWN") summary.unknown += 1;
  else if (status === "NEEDS_REVIEW") summary.needsReview += 1;
  else if (status === "NOT_FOUND") summary.notFound += 1;
  if (result?.creatorDropped) summary.creatorsDropped += 1;
  return summary;
}

/** Aggregate Instantly outcomes from completed job items. */
export async function loadVerificationOutcomeSummary(jobId: string): Promise<VerificationOutcomeSummary> {
  const items = await prisma.jobItem.findMany({
    where: { jobId, status: "COMPLETED" },
    select: { result: true },
  });
  const summary = emptyVerificationOutcomeSummary();
  for (const item of items) {
    const result = item.result as { status?: string; creatorDropped?: boolean } | null;
    tallyVerificationResult(summary, result);
  }
  return summary;
}

export function verificationOutcomeFromPayload(payload: unknown): VerificationOutcomeSummary | null {
  if (!payload || typeof payload !== "object") return null;
  const outcome = (payload as { outcome?: unknown }).outcome;
  if (!outcome || typeof outcome !== "object") return null;
  const row = outcome as Partial<VerificationOutcomeSummary>;
  if (typeof row.verified !== "number" || typeof row.invalid !== "number") return null;
  return {
    verified: row.verified,
    invalid: row.invalid,
    unknown: typeof row.unknown === "number" ? row.unknown : 0,
    needsReview: typeof row.needsReview === "number" ? row.needsReview : 0,
    notFound: typeof row.notFound === "number" ? row.notFound : 0,
    creatorsDropped: typeof row.creatorsDropped === "number" ? row.creatorsDropped : 0,
  };
}

export function withVerificationOutcome(
  payload: unknown,
  outcome: VerificationOutcomeSummary,
): Prisma.InputJsonValue {
  const base =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? { ...(payload as Record<string, unknown>) }
      : {};
  return { ...base, outcome } as Prisma.InputJsonValue;
}
