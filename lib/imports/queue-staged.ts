import { randomBytes } from "node:crypto";
import { copyFile, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseCsv, suggestMapping } from "@/lib/csv";
import { prisma } from "@/lib/db";
import { resolveStagedImport } from "@/lib/imports/staged";
import { enqueueProcessingJob } from "@/lib/jobs/queue";
import { ensureDataDirs, paths } from "@/lib/paths";

export type QueuedStagedImport = {
  processingJobId: string;
  importBatchId: string;
  rowCount: number;
  fileName: string;
};

/**
 * Copy a staged CSV into uploads/, create an IMPORT_CHANNELS job (SKIP duplicates),
 * and enqueue it. Cleanup of staged + working files runs when the import job finishes.
 */
export async function queueStagedImport(fileName: string): Promise<QueuedStagedImport | null> {
  const stagedPath = resolveStagedImport(fileName);
  if (!stagedPath) throw new Error(`Staged CSV is not available: ${fileName}`);

  const text = await readFile(stagedPath, "utf8");
  const table = parseCsv(text);
  if (table.length < 2) {
    await unlink(stagedPath).catch(() => undefined);
    return null;
  }

  const headers = table[0] ?? [];
  const numericMapping = suggestMapping(headers);
  const mapping: Record<string, string> = {};
  for (const [index, field] of Object.entries(numericMapping)) {
    mapping[String(index)] = field;
  }
  if (!Object.values(mapping).some((field) => field === "channel_id" || field === "channel_url" || field === "video_url")) {
    throw new Error("Staged CSV has no channel_id / channel_url / video_url column");
  }

  const token = randomBytes(16).toString("hex");
  const baseName = path.basename(stagedPath);
  await ensureDataDirs();
  const csvPath = path.join(paths.uploads, `${token}.csv`);
  const metaPath = path.join(paths.uploads, `${token}.json`);
  await copyFile(stagedPath, csvPath);
  await writeFile(
    metaPath,
    JSON.stringify({ fileName: baseName, stagedSource: baseName, autoImport: true }),
    "utf8",
  );

  const job = await prisma.processingJob.create({
    data: {
      type: "IMPORT_CHANNELS",
      name: `Import ${baseName} (auto)`,
      payload: { token, duplicateStrategy: "SKIP" },
    },
  });
  const batch = await prisma.importBatch.create({
    data: {
      fileName: baseName,
      storedFilePath: csvPath,
      duplicateStrategy: "SKIP",
      columnMapping: mapping,
      processingJobId: job.id,
    },
  });

  try {
    await enqueueProcessingJob(job.id);
  } catch (error) {
    await prisma.importBatch.update({
      where: { id: batch.id },
      data: { status: "FAILED", completedAt: new Date() },
    });
    throw error;
  }

  return {
    processingJobId: job.id,
    importBatchId: batch.id,
    rowCount: table.length - 1,
    fileName: baseName,
  };
}
