import { createReadStream } from "node:fs";
import readline from "node:readline";
import { parseCsvLine, zipCsvRow } from "@/lib/company-leads/parse-csv";

/** Columns shown in the import preview. The importer still reads the full row. */
export const COMPANY_PREVIEW_COLUMNS = [
  "BUSINESS NAME",
  "EMAIL",
  "WEB ADDRESS",
  "SIC NAME1",
  "NUMBER OF EMPLOYEES",
  "SALES VOLUME",
  "MAILING STATE",
] as const;

export type CompanyCsvSummary = {
  headers: string[];
  preview: string[][];
  rowCount: number;
  hasEmailColumn: boolean;
};

function headerIndex(headers: string[], name: string) {
  return headers.findIndex((header) => header.trim().toUpperCase() === name);
}

/** Stream a company CSV: headers, a few sample rows, and the data-row count. */
export async function summarizeCompanyCsv(filePath: string, sampleRows = 5): Promise<CompanyCsvSummary> {
  const rl = readline.createInterface({
    input: createReadStream(filePath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  let headers: string[] | null = null;
  const preview: string[][] = [];
  let rowCount = 0;
  for await (const line of rl) {
    if (!line.trim()) continue;
    if (!headers) {
      headers = parseCsvLine(line).map((header) => header.trim());
      continue;
    }
    rowCount += 1;
    if (preview.length < sampleRows) {
      const row = zipCsvRow(headers, parseCsvLine(line));
      preview.push(COMPANY_PREVIEW_COLUMNS.map((name) => row[headers!.find((header) => header.toUpperCase() === name) ?? ""] ?? ""));
    }
  }
  return {
    headers: headers ?? [],
    preview,
    rowCount,
    hasEmailColumn: headers != null && headerIndex(headers, "EMAIL") >= 0,
  };
}
