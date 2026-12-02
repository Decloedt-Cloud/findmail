/**
 * Fill the CSV columns that were added after the first company import.
 *
 * Does not delete rows. Streams the CSV into a staging table, then updates
 * company_leads by email in one statement.
 *
 *   npx tsx scripts/backfill-company-lead-columns.ts --dir=/path/to/csvs
 *   npx tsx scripts/backfill-company-lead-columns.ts --dir=/path/to/csvs --dry-run
 */

import "../lib/load-env";
import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/db";
import { normalizeCompanyLeadRow } from "../lib/company-leads/normalize";
import { parseCsvLine, zipCsvRow } from "../lib/company-leads/parse-csv";

const INSERT_BATCH = 1_000;

type ExtraRow = {
  email: string;
  fax: string | null;
  locationType: string | null;
  firmIndividual: string | null;
  creditScore: string | null;
  stockExchange: string | null;
  stockTicker: string | null;
  ncciCode: string | null;
  wcCa: string | null;
  wcDe: string | null;
  wcPa: string | null;
  wcMi: string | null;
  wcNj: string | null;
  wcNy: string | null;
  wcTx: string | null;
  isoCgl: string | null;
};

function argValue(flag: string): string | null {
  const hit = process.argv.find((a) => a.startsWith(`${flag}=`));
  return hit ? hit.slice(flag.length + 1) : null;
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

async function listCsvFiles(dir: string): Promise<string[]> {
  const names = await readdir(dir);
  return names
    .filter((name) => name.toLowerCase().endsWith(".csv"))
    .map((name) => path.join(dir, name))
    .sort();
}

function extras(row: NonNullable<ReturnType<typeof normalizeCompanyLeadRow>>): ExtraRow {
  return {
    email: row.emailNormalized,
    fax: row.fax,
    locationType: row.locationType,
    firmIndividual: row.firmIndividual,
    creditScore: row.creditScore,
    stockExchange: row.stockExchange,
    stockTicker: row.stockTicker,
    ncciCode: row.ncciCode,
    wcCa: row.wcCa,
    wcDe: row.wcDe,
    wcPa: row.wcPa,
    wcMi: row.wcMi,
    wcNj: row.wcNj,
    wcNy: row.wcNy,
    wcTx: row.wcTx,
    isoCgl: row.isoCgl,
  };
}

async function insertBatch(batch: ExtraRow[]) {
  if (batch.length === 0) return;
  const values = Prisma.join(
    batch.map(
      (row) =>
        Prisma.sql`(${row.email}, ${row.fax}, ${row.locationType}, ${row.firmIndividual}, ${row.creditScore}, ${row.stockExchange}, ${row.stockTicker}, ${row.ncciCode}, ${row.wcCa}, ${row.wcDe}, ${row.wcPa}, ${row.wcMi}, ${row.wcNj}, ${row.wcNy}, ${row.wcTx}, ${row.isoCgl})`,
    ),
  );
  await prisma.$executeRaw`
    INSERT INTO company_lead_csv_extras (
      email, fax, "locationType", "firmIndividual", "creditScore", "stockExchange", "stockTicker",
      "ncciCode", "wcCa", "wcDe", "wcPa", "wcMi", "wcNj", "wcNy", "wcTx", "isoCgl"
    )
    VALUES ${values}
    ON CONFLICT (email) DO UPDATE SET
      fax = EXCLUDED.fax,
      "locationType" = EXCLUDED."locationType",
      "firmIndividual" = EXCLUDED."firmIndividual",
      "creditScore" = EXCLUDED."creditScore",
      "stockExchange" = EXCLUDED."stockExchange",
      "stockTicker" = EXCLUDED."stockTicker",
      "ncciCode" = EXCLUDED."ncciCode",
      "wcCa" = EXCLUDED."wcCa",
      "wcDe" = EXCLUDED."wcDe",
      "wcPa" = EXCLUDED."wcPa",
      "wcMi" = EXCLUDED."wcMi",
      "wcNj" = EXCLUDED."wcNj",
      "wcNy" = EXCLUDED."wcNy",
      "wcTx" = EXCLUDED."wcTx",
      "isoCgl" = EXCLUDED."isoCgl"
  `;
}

async function main() {
  const dir = path.resolve(argValue("--dir") || process.env.COMPANY_LEADS_CSV_DIR || path.join(process.cwd(), "storage", "company-leads"));
  const dryRun = hasFlag("--dry-run");
  const files = await listCsvFiles(dir);
  if (files.length === 0) {
    console.error(`No CSV files in ${dir}`);
    process.exit(1);
  }
  console.log(`Dir: ${dir} (${files.length} files)${dryRun ? " (dry-run)" : ""}`);

  if (!dryRun) {
    await prisma.$executeRaw`DROP TABLE IF EXISTS company_lead_csv_extras`;
    await prisma.$executeRaw`
      CREATE UNLOGGED TABLE company_lead_csv_extras (
        email TEXT PRIMARY KEY,
        fax TEXT,
        "locationType" TEXT,
        "firmIndividual" TEXT,
        "creditScore" TEXT,
        "stockExchange" TEXT,
        "stockTicker" TEXT,
        "ncciCode" TEXT,
        "wcCa" TEXT,
        "wcDe" TEXT,
        "wcPa" TEXT,
        "wcMi" TEXT,
        "wcNj" TEXT,
        "wcNy" TEXT,
        "wcTx" TEXT,
        "isoCgl" TEXT
      )
    `;
  }

  const pending: ExtraRow[] = [];
  const counters = { read: 0, kept: 0, skipped: 0 };
  for (const file of files) {
    console.log(`→ ${path.basename(file)}`);
    const rl = readline.createInterface({
      input: createReadStream(file, { encoding: "utf8" }),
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
        continue;
      }
      counters.kept += 1;
      if (!dryRun) {
        pending.push(extras(lead));
        if (pending.length >= INSERT_BATCH) {
          await insertBatch(pending);
          pending.length = 0;
        }
      }
      if (counters.read % 100_000 === 0) {
        console.log(`  … read=${counters.read} kept=${counters.kept} skipped=${counters.skipped}`);
      }
    }
  }
  if (!dryRun) await insertBatch(pending);

  if (dryRun) {
    console.log("Dry run", counters);
    await prisma.$disconnect();
    return;
  }

  console.log("Updating company_leads…", counters);
  const updated = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET LOCAL statement_timeout = 0`;
      return tx.$executeRaw`
        UPDATE "company_leads" AS c SET
          fax = s.fax,
          "locationType" = s."locationType",
          "firmIndividual" = s."firmIndividual",
          "creditScore" = s."creditScore",
          "stockExchange" = s."stockExchange",
          "stockTicker" = s."stockTicker",
          "ncciCode" = s."ncciCode",
          "wcCa" = s."wcCa",
          "wcDe" = s."wcDe",
          "wcPa" = s."wcPa",
          "wcMi" = s."wcMi",
          "wcNj" = s."wcNj",
          "wcNy" = s."wcNy",
          "wcTx" = s."wcTx",
          "isoCgl" = s."isoCgl"
        FROM company_lead_csv_extras AS s
        WHERE c."emailNormalized" = s.email
      `;
    },
    { timeout: 60 * 60 * 1000, maxWait: 60_000 },
  );
  await prisma.$executeRaw`DROP TABLE company_lead_csv_extras`;
  console.log("Done", { ...counters, updated });
  await prisma.$disconnect();
}

main().catch(async (error) => {
  console.error(error);
  await prisma.$disconnect().catch(() => undefined);
  process.exit(1);
});
