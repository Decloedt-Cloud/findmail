import { NextResponse } from "next/server";
import { ApiError, jsonError, requireUser } from "@/lib/api";
import { prisma } from "@/lib/db";
import { loadJobItemOutcomes } from "@/lib/jobs/load-item-outcomes";
import {
  loadVerificationOutcomeSummary,
  verificationOutcomeFromPayload,
} from "@/lib/jobs/verify-summary";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    await requireUser();
    const { id } = await context.params;
    const url = new URL(request.url);
    const itemsPage = Math.max(1, Number(url.searchParams.get("itemsPage") || 1));

    const job = await prisma.processingJob.findUnique({
      where: { id },
      include: {
        errors: { orderBy: { createdAt: "desc" }, take: 100 },
        searchJob: true,
        importBatch: true,
        exportRecord: true,
      },
    });
    if (!job) throw new ApiError(404, "Job not found");

    let verificationOutcome = null;
    if (job.type === "VERIFY_EMAILS") {
      verificationOutcome =
        verificationOutcomeFromPayload(job.payload) ?? (await loadVerificationOutcomeSummary(job.id));
    }

    const itemOutcomes = await loadJobItemOutcomes(job.id, job.type, job.payload, itemsPage);

    return NextResponse.json({
      job: {
        ...job,
        verificationOutcome,
        itemOutcomes: itemOutcomes.outcomes,
        itemOutcomesMeta: {
          total: itemOutcomes.total,
          page: itemOutcomes.page,
          pageSize: itemOutcomes.pageSize,
          source: itemOutcomes.source,
        },
      },
    });
  } catch (error) {
    return jsonError(error);
  }
}
