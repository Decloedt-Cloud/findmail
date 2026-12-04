/**
 * Queue one ICP harvest run (search one taxonomy slice → keep the channels that
 * fit → write them straight to the catalog).
 *
 * The worker already does this on its own every 10 minutes; this CLI is for
 * starting a run now — after a deploy, or when the worker just came up.
 *
 * Usage:
 *   npm run harvest:icp
 *   docker compose exec -T web npm run harvest:icp
 *
 * Needs INVIDIOUS_INSTANCE, REDIS_URL, DATABASE_URL, and a running worker.
 */
import "../lib/load-env";
import { prisma } from "../lib/db";
import { ensureHarvestIcpJob, nextHarvestTarget } from "../lib/jobs/harvest-icp";

async function main() {
  const id = await ensureHarvestIcpJob();
  if (id) {
    console.log(`Queued HARVEST_ICP_CHANNELS job ${id}. Watch Processing jobs (Cancel supported).`);
    return;
  }

  const target = await nextHarvestTarget();
  const next = target ? `${target.domain.label} · ${target.country}` : "none";
  console.log(
    [
      "Nothing was queued. The harvest runs only when all of these are true:",
      "  · INVIDIOUS_INSTANCE is set",
      "  · the harvest is not paused from the dashboard",
      "  · no harvest run is already QUEUED or RUNNING",
      "  · no Discover or ICP match job is running",
      "  · the cooldown after a rate limit has passed",
      "",
      `Next slice: ${next}`,
    ].join("\n"),
  );
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Could not queue the ICP harvest.");
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => undefined);
  });
