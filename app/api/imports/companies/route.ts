import { readFile } from "node:fs/promises";
import path from "node:path";
import { NextResponse } from "next/server";
import { z } from "zod";
import { ApiError, enforceRateLimit, jsonError, readJson, requireUser } from "@/lib/api";
import { audit } from "@/lib/audit";
import { prisma } from "@/lib/db";
import { queueJob } from "@/lib/jobs/actions";
import { insideDir, paths } from "@/lib/paths";

const companyImportConfirmSchema = z.object({
  token: z.string().min(8),
  replaceExisting: z.boolean().optional().default(false),
});

export async function POST(request: Request) {
  try {
    const user = await requireUser();
    await enforceRateLimit(`import-companies:${user.id}`, 10, 60 * 60 * 1000);
    const input = companyImportConfirmSchema.parse(await readJson(request));
    const metaPath = path.join(paths.uploads, `${input.token}.json`);
    const csvPath = path.join(paths.uploads, `${input.token}.csv`);
    if (!insideDir(paths.uploads, metaPath) || !insideDir(paths.uploads, csvPath)) throw new ApiError(400, "Import token is not valid");
    const meta = JSON.parse(await readFile(metaPath, "utf8")) as { fileName?: string; userId?: string; kind?: string; rowCount?: number };
    if (meta.kind !== "companies") throw new ApiError(400, "This upload is not a company CSV");
    if (meta.userId !== user.id && user.role !== "ADMIN") throw new ApiError(403, "You do not have access to this upload");
    const fileName = meta.fileName || "companies.csv";
    const job = await prisma.processingJob.create({
      data: {
        type: "IMPORT_COMPANIES",
        name: `Import ${fileName}`,
        userId: user.id,
        totalRecords: meta.rowCount ?? 0,
        payload: { token: input.token, replaceExisting: input.replaceExisting, fileName },
      },
    });
    await queueJob(job.id);
    await audit(user.id, "import.companies.start", "processingJob", job.id);
    return NextResponse.json({ processingJobId: job.id }, { status: 202 });
  } catch (error) {
    return jsonError(error);
  }
}
