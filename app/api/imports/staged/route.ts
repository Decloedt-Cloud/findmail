import { randomBytes } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { NextResponse } from "next/server";
import { ApiError, enforceRateLimit, jsonError, readJson, requireUser } from "@/lib/api";
import { parseCsv, suggestMapping } from "@/lib/csv";
import { prisma } from "@/lib/db";
import { readHarvestLive, readHarvestSummary } from "@/lib/jobs/harvest-live";
import { isHarvestPaused } from "@/lib/jobs/harvest-icp";
import { listStagedImports, resolveStagedImport } from "@/lib/imports/staged";
import { ensureDataDirs, paths } from "@/lib/paths";
import { z } from "zod";

const previewSchema = z.object({
  fileName: z.string().min(1).max(200),
});

/** Excel on Windows often saves CSV as Windows-1252 rather than UTF-8. */
function decodeCsv(bytes: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/**
 * The last harvest run, as the Import page shows it. Read from PostgreSQL, not
 * from a progress file: the worker and the web process do not share a disk.
 */
async function lastHarvest() {
  const job = await prisma.processingJob.findFirst({
    where: { type: "HARVEST_ICP_CHANNELS" },
    orderBy: { createdAt: "desc" },
  });
  if (!job) return null;
  return {
    id: job.id,
    name: job.name,
    status: job.status,
    progress: job.progress,
    checked: job.processedRecords,
    total: job.totalRecords,
    kept: job.successCount,
    duplicates: job.duplicatesPrevented,
    errors: job.failureCount,
    message: job.errorSummary ?? readHarvestSummary(job.payload),
    startedAt: job.startedAt?.toISOString() ?? null,
    completedAt: job.completedAt?.toISOString() ?? null,
    live: readHarvestLive(job.payload),
  };
}

export async function GET() {
  try {
    await requireUser();
    const [files, harvest, paused] = await Promise.all([
      listStagedImports(),
      lastHarvest(),
      isHarvestPaused(),
    ]);
    return NextResponse.json({ files, harvest, paused });
  } catch (error) {
    return jsonError(error);
  }
}

/** Preview a CSV already on the server (written by a seed script into staged-imports). */
export async function POST(request: Request) {
  try {
    const user = await requireUser();
    await enforceRateLimit(`import-staged:${user.id}`, 30, 60 * 60 * 1000);
    const input = previewSchema.parse(await readJson(request));
    const stagedPath = resolveStagedImport(input.fileName);
    if (!stagedPath) throw new ApiError(400, "That staged CSV is not available");
    let bytes: Buffer;
    try {
      bytes = await readFile(stagedPath);
    } catch {
      throw new ApiError(404, "That staged CSV is no longer on the server");
    }
    if (bytes.length <= 0) throw new ApiError(400, "The CSV file is empty");
    const text = decodeCsv(bytes);
    if (text.includes("\0")) throw new ApiError(400, "The file does not look like a CSV");
    const table = parseCsv(text);
    if (table.length < 2) {
      await unlink(stagedPath).catch(() => undefined);
      throw new ApiError(
        400,
        "That staged CSV had no data rows (header only). We removed it — upload a file with at least one channel.",
      );
    }
    const headers = table[0] ?? [];
    const mapping = suggestMapping(headers);
    const token = randomBytes(16).toString("hex");
    const fileName = path.basename(stagedPath);
    await ensureDataDirs();
    await writeFile(path.join(paths.uploads, `${token}.csv`), text, "utf8");
    await writeFile(
      path.join(paths.uploads, `${token}.json`),
      JSON.stringify({
        fileName,
        userId: user.id,
        stagedSource: fileName,
      }),
      "utf8",
    );
    return NextResponse.json({
      token,
      fileName,
      headers,
      mapping,
      preview: table.slice(0, 6),
      rowCount: table.length - 1,
      staged: true,
    });
  } catch (error) {
    return jsonError(error);
  }
}
