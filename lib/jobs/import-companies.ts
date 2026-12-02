import { createReadStream } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { randomBytes } from "node:crypto";
import { prisma } from "@/lib/db";
import { normalizeCompanyLeadRow, type NormalizedCompanyLead } from "@/lib/company-leads/normalize";
import { parseCsvLine, zipCsvRow } from "@/lib/company-leads/parse-csv";
import { isCancelled, markRunning } from "@/lib/jobs/progress";
import { insideDir, paths } from "@/lib/paths";

const FLUSH_BATCH = 500;

type LeadRow = NormalizedCompanyLead & {
  sourceFile: string;
  importBatchId: string;
};

export async function runCompanyImport(jobId: string) {
  const job = await prisma.processingJob.findUnique({ where: { id: jobId } });
  if (!job) throw new Error("Import job is missing");
  const payload = job.payload as { token?: string; replaceExisting?: boolean; fileName?: string };
  const token = payload.token ?? "";
  const csvPath = path.join(paths.uploads, `${token}.csv`);
  if (!token || !insideDir(paths.uploads, csvPath)) throw new Error("Company CSV is missing");
  if (!(await markRunning(jobId))) return;

  if (payload.replaceExisting) {
    await prisma.companyLead.deleteMany({});
  }

  const batchId = `ui-${new Date().toISOString().slice(0, 10)}-${randomBytes(3).toString("hex")}`;
  const sourceFile = payload.fileName || "companies.csv";
  const seenEmails = new Set<string>();
  const pending: LeadRow[] = [];
  const counters = { read: 0, kept: 0, skipped: 0, duplicates: 0, inserted: 0 };
  let cancelled = false;

  const flush = async () => {
    if (pending.length === 0) return;
    const result = await prisma.companyLead.createMany({ data: pending, skipDuplicates: true });
    counters.inserted += result.count;
    counters.duplicates += pending.length - result.count;
    pending.length = 0;
  };

  const publish = async () => {
    const total = Math.max(job.totalRecords, counters.read);
    await prisma.processingJob.update({
      where: { id: jobId },
      data: {
        processedRecords: counters.read,
        totalRecords: total,
        successCount: counters.inserted,
        failureCount: counters.skipped,
        duplicatesPrevented: counters.duplicates,
        progress: total > 0 ? Math.min(99, Math.round((counters.read / total) * 100)) : 0,
      },
    });
  };

  const rl = readline.createInterface({
    input: createReadStream(csvPath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  let headers: string[] | null = null;
  for await (const line of rl) {
    if (!line.trim()) continue;
    if (!headers) {
      headers = parseCsvLine(line).map((header) => header.trim());
      continue;
    }
    counters.read += 1;
    const lead = normalizeCompanyLeadRow(zipCsvRow(headers, parseCsvLine(line)));
    if (!lead) {
      counters.skipped += 1;
    } else if (seenEmails.has(lead.emailNormalized)) {
      counters.duplicates += 1;
    } else {
      seenEmails.add(lead.emailNormalized);
      counters.kept += 1;
      pending.push({ ...lead, sourceFile, importBatchId: batchId });
    }
    if (pending.length >= FLUSH_BATCH) await flush();
    if (counters.read % 5000 === 0) {
      if (await isCancelled(jobId)) {
        cancelled = true;
        break;
      }
      await publish();
    }
  }
  if (!cancelled) await flush();

  await prisma.processingJob.update({
    where: { id: jobId },
    data: {
      status: cancelled ? "CANCELLED" : "COMPLETED",
      progress: cancelled ? undefined : 100,
      totalRecords: counters.read,
      processedRecords: counters.read,
      successCount: counters.inserted,
      failureCount: counters.skipped,
      duplicatesPrevented: counters.duplicates,
      completedAt: new Date(),
      errorSummary: counters.skipped > 0 ? `${counters.skipped} rows had no usable email` : null,
    },
  });
}
