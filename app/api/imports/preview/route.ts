import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { Readable } from "node:stream";
import type { ReadableStream as NodeWebStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import { NextResponse } from "next/server";
import { ApiError, enforceRateLimit, jsonError, requireUser } from "@/lib/api";
import { COMPANY_PREVIEW_COLUMNS, summarizeCompanyCsv } from "@/lib/company-leads/summarize";
import { parseCsv, suggestMapping } from "@/lib/csv";
import { ensureDataDirs, paths } from "@/lib/paths";

const MAX_BYTES = Number(process.env.MAX_UPLOAD_BYTES || 5_242_880);
const MAX_COMPANY_BYTES = 300 * 1024 * 1024;

/** Excel on Windows often saves CSV as Windows-1252 rather than UTF-8. Try UTF-8 first, then fall back. */
function decodeCsv(bytes: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireUser();
    await enforceRateLimit(`import-preview:${user.id}`, 30, 60 * 60 * 1000);
    const form = await request.formData();
    const file = form.get("file");
    const kind = String(form.get("kind") || "creators");
    if (!(file instanceof File)) throw new ApiError(400, "Choose a CSV file");
    if (file.size <= 0) throw new ApiError(400, "The CSV file is empty");
    if (!file.name.toLowerCase().endsWith(".csv")) throw new ApiError(400, "Only .csv files are supported");
    if (kind === "companies") {
      if (file.size > MAX_COMPANY_BYTES) throw new ApiError(413, "Company CSV files must be 300 MB or smaller");
      return NextResponse.json(await previewCompanies(file, user.id));
    }
    if (file.size > MAX_BYTES) throw new ApiError(413, "CSV files must be 5 MB or smaller");
    const text = decodeCsv(Buffer.from(await file.arrayBuffer()));
    if (text.includes("\0")) throw new ApiError(400, "The file does not look like a CSV");
    const table = parseCsv(text);
    if (table.length < 2) throw new ApiError(400, "The CSV needs a header row and at least one data row");
    const headers = table[0] ?? [];
    const mapping = suggestMapping(headers);
    const token = randomBytes(16).toString("hex");
    await ensureDataDirs();
    await writeFile(path.join(paths.uploads, `${token}.csv`), text, "utf8");
    await writeFile(
      path.join(paths.uploads, `${token}.json`),
      JSON.stringify({ fileName: path.basename(file.name), userId: user.id }),
      "utf8",
    );
    return NextResponse.json({
      token,
      fileName: path.basename(file.name),
      headers,
      mapping,
      preview: table.slice(0, 6),
      rowCount: table.length - 1,
    });
  } catch (error) {
    return jsonError(error);
  }
}

async function previewCompanies(file: File, userId: string) {
  const token = randomBytes(16).toString("hex");
  await ensureDataDirs();
  const csvPath = path.join(paths.uploads, `${token}.csv`);
  const stream = file.stream() as unknown as NodeWebStream<Uint8Array>;
  await pipeline(Readable.fromWeb(stream), createWriteStream(csvPath));
  const summary = await summarizeCompanyCsv(csvPath);
  if (!summary.hasEmailColumn || summary.rowCount < 1) {
    await unlink(csvPath).catch(() => undefined);
    throw new ApiError(400, "The company CSV needs an EMAIL column and at least one data row");
  }
  await writeFile(
    path.join(paths.uploads, `${token}.json`),
    JSON.stringify({ fileName: path.basename(file.name), userId, kind: "companies", rowCount: summary.rowCount }),
    "utf8",
  );
  return {
    kind: "companies" as const,
    token,
    fileName: path.basename(file.name),
    headers: [...COMPANY_PREVIEW_COLUMNS],
    preview: summary.preview,
    rowCount: summary.rowCount,
  };
}
