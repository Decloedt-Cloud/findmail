import { NextResponse } from "next/server";
import type { JobStatus, Prisma } from "@prisma/client";
import { jsonError, requireUser } from "@/lib/api";
import { prisma } from "@/lib/db";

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
    const where: Prisma.ProcessingJobWhereInput = {};
    if (rawStatus && JOB_STATUSES.has(rawStatus as JobStatus)) {
      where.status = rawStatus as JobStatus;
    }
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
