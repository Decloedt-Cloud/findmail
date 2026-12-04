/**
 * Queue a BUILD_ICP_CSV processing job (search → enrich → staged CSV → import).
 * The worker runs the build so it shows under Processing jobs and can be Cancelled.
 *
 * Usage:
 *   npm run csv:icp-import -- --source invidious
 *   docker compose exec -T web npm run csv:icp-import -- --source invidious
 *
 * Hourly cron:
 *   0 * * * * cd /var/www/findmail && flock -n /tmp/findmail-icp-csv.lock \
 *     docker compose exec -T web npm run csv:icp-import -- --source invidious \
 *     >> /var/log/findmail-icp-csv.log 2>&1
 *
 * Options: --source auto|invidious|youtube · --gap <ms> · --pages <n> · --region XX
 *          --no-import · --include-existing · --query "phrase" (repeatable)
 *          --no-contact (write every ICP-band row, even without a public contact)
 */
import "../lib/load-env";
import { ensureBuildIcpCsvJob, type BuildIcpCsvPayload } from "../lib/jobs/build-icp-csv";
import { prisma } from "../lib/db";

function argValues(flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < process.argv.length; i += 1) {
    if (process.argv[i] === flag && process.argv[i + 1]) out.push(process.argv[++i]!);
  }
  return out;
}

function argValue(flag: string, fallback = ""): string {
  const values = argValues(flag);
  return values[values.length - 1] ?? fallback;
}

function hasFlag(flag: string) {
  return process.argv.includes(flag);
}

async function main() {
  const sourceRaw = argValue("--source", "auto").toLowerCase();
  const source =
    sourceRaw === "invidious" || sourceRaw === "youtube" || sourceRaw === "auto"
      ? (sourceRaw as BuildIcpCsvPayload["source"])
      : "auto";
  const gapRaw = argValue("--gap", "") || process.env.ICP_INVIDIOUS_GAP_MS || "";
  const gapMs = gapRaw.trim() ? Number(gapRaw) : undefined;
  const pagesRaw = argValue("--pages", "");
  const pages = pagesRaw.trim() ? Number(pagesRaw) : undefined;
  const queries = argValues("--query");

  const payload: BuildIcpCsvPayload = {
    source,
    gapMs: gapMs != null && Number.isFinite(gapMs) ? gapMs : undefined,
    pages: pages != null && Number.isFinite(pages) ? pages : undefined,
    region: argValue("--region", "") || undefined,
    noImport: hasFlag("--no-import"),
    includeExisting: hasFlag("--include-existing"),
    requireContact: hasFlag("--no-contact") ? false : undefined,
    queries: queries.length > 0 ? queries : undefined,
  };

  const { id, created } = await ensureBuildIcpCsvJob(payload);
  if (created) {
    console.log(`Queued BUILD_ICP_CSV job ${id}. Watch Processing jobs (Cancel supported).`);
  } else {
    console.log(
      `BUILD_ICP_CSV already queued/running (${id}). Not starting a second build. Open Processing jobs to watch or Cancel.`,
    );
  }
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Could not queue ICP CSV build.");
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => undefined);
  });
