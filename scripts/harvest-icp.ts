/**
 * Queue one ICP harvest run (search one taxonomy slice → keep the channels that
 * fit → write them straight to the catalog).
 *
 * The worker already does this on its own every half hour; this CLI is for
 * starting a run now — after a deploy, when the worker just came up, or to
 * re-read one slice after changing the search wording.
 *
 * Usage:
 *   npm run harvest:icp
 *   npm run harvest:icp -- --domain=business/marketing/general --country=FR
 *   docker compose exec -T web npm run harvest:icp -- --domain=… --country=…
 *
 * Needs INVIDIOUS_INSTANCE, REDIS_URL, DATABASE_URL, and a running worker.
 */
import "../lib/load-env";
import { DISCOVERY_DOMAINS } from "../lib/discovery-catalog";
import { prisma } from "../lib/db";
import { ensureHarvestIcpJob, HARVEST_COUNTRIES, harvestBlockedReason, nextHarvestTarget } from "../lib/jobs/harvest-icp";
import { namedHarvestSlice } from "../lib/jobs/harvest-slice";

/** `--domain=a/b/c` and `--country=FR`, in either order. */
function readNamedSlice(argv: readonly string[]) {
  const value = (name: string) => {
    const prefix = `--${name}=`;
    const hit = argv.find((arg) => arg.startsWith(prefix));
    return hit ? hit.slice(prefix.length).trim() : "";
  };
  const domainId = value("domain");
  const country = value("country");
  if (!domainId && !country) return null;
  return { domainId, country };
}

function printUsage(reason: string) {
  console.error(
    [
      reason,
      "",
      "  --domain=<path>   one of the catalogue paths, e.g. business/marketing/general",
      "  --country=<code>  one of the markets the sweep rotates on",
      "",
      `Markets: ${HARVEST_COUNTRIES.join(", ")}`,
      `Example: npm run harvest:icp -- --domain=${DISCOVERY_DOMAINS[0]?.id} --country=FR`,
    ].join("\n"),
  );
}

async function main() {
  const named = readNamedSlice(process.argv.slice(2));
  if (named) {
    /* Validated here as well as in the job so a typo fails with the accepted
       shapes, instead of "nothing was queued" and a wall of generic reasons. */
    const slice = namedHarvestSlice({
      domains: DISCOVERY_DOMAINS,
      countries: HARVEST_COUNTRIES,
      domainId: named.domainId,
      country: named.country,
    });
    if (!slice) {
      printUsage(
        `No such slice: domain "${named.domainId || "(missing)"}" · country "${named.country || "(missing)"}".`,
      );
      process.exitCode = 1;
      return;
    }
  }

  const id = await ensureHarvestIcpJob(new Date(), named ?? undefined);
  if (id) {
    console.log(`Queued HARVEST_ICP_CHANNELS job ${id}. Watch Processing jobs (Cancel supported).`);
    return;
  }

  /* The reason was already computed inside the queue call; printing a checklist
     instead made a blocked run look like five possibilities rather than one
     fact. Say which gate closed. A named slice ignores the pause, so read the
     same ways the job did. */
  const blocked = await harvestBlockedReason(new Date(), { ignorePause: Boolean(named) });
  if (blocked) {
    console.error(`Nothing was queued: ${blocked}`);
    return;
  }

  const target = await nextHarvestTarget();
  const next = target ? `${target.domain.label} · ${target.country}` : "none";
  console.error(
    [
      "Nothing was queued: no slice was available.",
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
