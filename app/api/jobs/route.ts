import { NextResponse } from "next/server";
import type { JobStatus, JobType, Prisma } from "@prisma/client";
import { jsonError, requireUser } from "@/lib/api";
import { prisma } from "@/lib/db";
import { BACKGROUND_JOB_TYPES } from "@/lib/jobs/presentation";

const JOB_STATUSES = new Set<JobStatus>([
  "QUEUED",
  "RUNNING",
  "COMPLETED",
  "PARTIALLY_COMPLETED",
  "FAILED",
  "CANCELLED",
]);

export async function GET(request: Request) {
  try {
    await requireUser();
    const url = new URL(request.url);
    const page = Math.max(1, Number(url.searchParams.get("page") || 1));
    const pageSize = Math.min(100, Math.max(1, Number(url.searchParams.get("pageSize") || 10)));
    const rawStatus = url.searchParams.get("status")?.trim().toUpperCase() ?? "";
    const rawType = url.searchParams.get("type")?.trim().toUpperCase() ?? "";
    const where: Prisma.ProcessingJobWhereInput = {};
    if (rawStatus && JOB_STATUSES.has(rawStatus as JobStatus)) {
      where.status = rawStatus as JobStatus;
    }
    /* Background sweeps stay out of the operator list unless asked for. */
    if (rawType) where.type = rawType as JobType;
    else where.type = { notIn: [...BACKGROUND_JOB_TYPES] };
    const [total, jobs] = await prisma.$transaction([
      prisma.processingJob.count({ where }),
      prisma.processingJob.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);
    return NextResponse.json({ jobs, total, page, pageSize });
  } catch (error) {
    return jsonError(error);
  }
}
