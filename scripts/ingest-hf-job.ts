/**
 * Queue one Hugging Face ingest run as a tracked job.
 *
 *   npm run ingest:hf
 *   docker compose exec -T web npm run ingest:hf
 *   npm run ingest:hf -- --target=500 --countries=FR,BE
 *
 * The same work as `import:hf-ingest`, but as an `INGEST_HF_CHANNELS` row:
 * progress on the dashboard, cancellation from Processing jobs, counters on the
 * job page. This CLI only enqueues; the worker does the crawl.
 *
 * Needs REDIS_URL, DATABASE_URL, a running worker, and a catalog source
 * (INVIDIOUS_INSTANCE or YOUTUBE_API_KEY).
 */
import "../lib/load-env";
import { prisma } from "../lib/db";
import { HF_INGEST_MAX_TARGET, hfIngestAvailability, queueHfIngest } from "../lib/jobs/hf-ingest";
import { argValue, positiveInt } from "./hf-channels";

async function main() {
  /* No `--target`: the value saved on the dashboard applies, so the CLI and the
     card never disagree about the size of a run. */
  const rawTarget = argValue("--target");
  const target = rawTarget ? Math.min(HF_INGEST_MAX_TARGET, positiveInt("--target", HF_INGEST_MAX_TARGET)) : undefined;
  const countries = argValue("--countries")
    ?.split(",")
    .map((code) => code.trim().toUpperCase())
    .filter(Boolean);

  const availability = await hfIngestAvailability();
  if (!availability.available) {
    console.log(
      "Nothing was queued: no catalog source is configured. Set INVIDIOUS_INSTANCE or YOUTUBE_API_KEY and restart the worker.",
    );
    return;
  }

  let id: string;
  try {
    id = await queueHfIngest({ target, countries });
  } catch (error) {
    console.log(`Nothing was queued. ${error instanceof Error ? error.message : "Could not queue the run."}`);
    return;
  }
  console.log(`Queued INGEST_HF_CHANNELS job ${id} · reading through ${availability.source ?? "the catalog source"}.`);
  console.log("Watch Processing jobs for progress (Cancel supported).");
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Could not queue the Hugging Face ingest.");
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => undefined);
  });
