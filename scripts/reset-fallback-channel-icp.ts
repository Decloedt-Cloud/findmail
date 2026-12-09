import "../lib/load-env";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/db";
import { emptyListCount, isFallbackProfile, looksLikeFallbackShape } from "../lib/icp/fallback-profile";

/**
 * Removes the audience profiles `fallbackChannelIcp` wrote before the hold
 * existed.
 *
 * Those rows were not marked: the fallback was stored exactly like a real reply,
 * and embedded, so an advertiser could be shown an audience assembled from the
 * channel's own keywords. The stored profile is the only evidence, and the
 * signature it leaves is exact (see `lib/icp/fallback-profile.ts`).
 *
 * Setting `channelIcp` back to SQL NULL returns the row to the backfill's queue,
 * where `writeChannelIcpDetailed` will either write a real profile or hold the
 * row — it can no longer fabricate one. The embedding is left alone: the row
 * leaves every proposable filter the moment its profile is null, and the next
 * successful write recomputes the embedding because its content hash changes.
 *
 * Dry run by default; `--apply` is the only thing that writes. A channel renamed
 * since its profile was written no longer matches its own title; `--apply-loose`
 * (with `--apply`) also resets those whose four lists are all empty — the fallback
 * always left them empty, and a real reply that left them empty describes no
 * audience a match can use.
 */

const BATCH = 500;
const SAMPLE = 10;
const apply = process.argv.includes("--apply");
/** The rename leftovers, reset only when asked for explicitly. */
const applyLoose = process.argv.includes("--apply-loose") && apply;

type Row = {
  id: string;
  youtubeChannelId: string;
  channelName: string;
  channelIcp: unknown;
  channelIcpHeldAt: Date | null;
};

async function main() {
  let cursor: string | null = null;
  let scanned = 0;
  let flagged = 0;
  let held = 0;
  let allListsEmpty = 0;
  let loose = 0;
  let looseEmpty = 0;
  const sample: string[] = [];
  const looseSample: string[] = [];

  for (;;) {
    const rows: Row[] = await prisma.creator.findMany({
      where: cursor ? { id: { gt: cursor } } : undefined,
      orderBy: { id: "asc" },
      take: BATCH,
      select: {
        id: true,
        youtubeChannelId: true,
        channelName: true,
        channelIcp: true,
        channelIcpHeldAt: true,
      },
    });
    if (rows.length === 0) break;

    const reset: string[] = [];
    for (const creator of rows) {
      scanned += 1;
      cursor = creator.id;
      if (!isFallbackProfile(creator.channelName, creator.channelIcp)) {
        /* A channel renamed since its profile was written keeps the shape but no
           longer matches its own title. The lists settle it: the fallback always
           left all four empty, and a real reply that left them empty describes no
           audience a match can use — so resetting one is no loss either way.
           `--apply-loose` is separate because this is a judgement, not a proof. */
        if (looksLikeFallbackShape(creator.channelIcp)) {
          loose += 1;
          if (emptyListCount(creator.channelIcp) === 4) {
            looseEmpty += 1;
            if (applyLoose) reset.push(creator.id);
          }
          if (looseSample.length < SAMPLE) {
            looseSample.push(`${creator.youtubeChannelId} · ${creator.channelName}`);
          }
        }
        continue;
      }
      flagged += 1;
      if (creator.channelIcpHeldAt) held += 1;
      if (emptyListCount(creator.channelIcp) === 4) allListsEmpty += 1;
      if (sample.length < SAMPLE) {
        sample.push(`${creator.youtubeChannelId} · ${creator.channelName}`);
      }
      reset.push(creator.id);
    }

    if (apply && reset.length > 0) {
      await prisma.creator.updateMany({
        where: { id: { in: reset } },
        data: { channelIcp: Prisma.DbNull },
      });
    }
  }

  if (sample.length > 0) {
    console.log("Sample of the profiles recognised:");
    for (const line of sample) console.log(`  ${line}`);
  }
  if (loose > 0) {
    console.log(
      `Fallback-shaped but not on the current title: ${loose} (${looseEmpty} with no lists at all):`,
    );
    for (const line of looseSample) console.log(`  ${line}`);
    if (looseEmpty < loose) {
      /* A real reply that names "<something> viewers" and opens with "People who
         watch" but filled a list is not worth resetting blind — read those. */
      console.log(`  ${loose - looseEmpty} of them keep at least one list: read those by hand.`);
    }
  }
  /* A flagged profile whose four lists are all empty corroborates the signature;
     if this is much lower than the total, read the sample before writing. */
  console.log(`Corroborated by empty lists: ${allListsEmpty}/${flagged}`);
  if (held > 0) console.log(`Already held: ${held}`);
  console.log(
    apply
      ? `Done. scanned=${scanned} reset=${flagged}${applyLoose ? ` +${looseEmpty} rename leftovers` : ""}`
      : `Dry run. scanned=${scanned} would-reset=${flagged}${applyLoose ? ` +${looseEmpty} rename leftovers` : ""}`
        + `. Re-run with --apply to reset${looseEmpty > 0 && !applyLoose ? ", --apply --apply-loose to include the leftovers" : ""}.`,
  );
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Reset failed.");
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
