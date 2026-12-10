import "../lib/load-env";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/db";
import { hasPublicContact } from "../lib/creators/contact";
import {
  REASON_LABEL,
  repairableByReread,
  unmatchableReasons,
  type UnmatchableReason,
} from "../lib/creators/matchable";
import { createCatalogClient } from "../lib/youtube/catalog-client";
import { YouTubeApiError } from "../lib/youtube/client";
import { ICP_MAX_SUBSCRIBERS } from "../lib/icp/audience";

/**
 * Why the dashboard's "Not matchable for ICP" shows a number, and which of those
 * creators a re-read can actually fix.
 *
 * Usage:
 *   npx tsx scripts/repair-matchable-creators.ts            # diagnose only
 *   npx tsx scripts/repair-matchable-creators.ts --apply    # re-read and store
 *   npx tsx scripts/repair-matchable-creators.ts --limit=50 --apply
 *   npx tsx scripts/repair-matchable-creators.ts --delete-above            # preview
 *   npx tsx scripts/repair-matchable-creators.ts --delete-above --apply    # delete
 *
 * The card is `total − matchable` (`lib/analytics.ts`), so a creator counts as
 * unmatchable for any of five reasons (`lib/creators/matchable.ts`). Only one is
 * settled by a re-read: a subscriber count that was never read, or that the
 * platform published since. `no-icp` and `no-contact` are missing writes, not
 * missing facts, and another script fills them. The two band reasons are a
 * property of the channel: nothing local invents them.
 *
 * `--delete-above` removes the channels the ICP catalog can never propose
 * because they outgrew `ICP_MAX_SUBSCRIBERS`. Deletion is irreversible, so it
 * prints what it would remove and does nothing until `--apply` is passed. Only
 * visible channels are pruned: a `hidden` one is already out of the card, and
 * hiding a channel is a decision (a "do not contact again") worth keeping.
 */

const BATCH = 50;
const SCAN_PAGE = 500;

function flag(name: string): string | undefined {
  const arg = process.argv.find((value) => value.startsWith(`--${name}=`));
  return arg?.slice(name.length + 3);
}

function apply(): boolean {
  return process.argv.includes("--apply");
}

function takeLimit(): number {
  const parsed = Number(flag("limit"));
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

type Candidate = ScannedRow & { reasons: UnmatchableReason[] };

function hasChannelIcp(value: unknown) {
  return value != null && value !== Prisma.DbNull;
}

/** One creator, with the checks `MATCHABLE_FOR_ICP` would run, evaluated once. */
function classify(row: ScannedRow): Candidate {
  return {
    ...row,
    reasons: unmatchableReasons({
      hasChannelIcp: hasChannelIcp(row.channelIcp),
      hasUsableContact: hasPublicContact({
        instagramUrl: row.instagramUrl,
        twitterUrl: row.twitterUrl,
        tiktokUrl: row.tiktokUrl,
        emailCount: row.emails.length,
      }),
      subscriberVisibility: row.subscriberVisibility,
      subscriberCount: row.subscriberCount,
    }),
  };
}

type ScannedRow = {
  id: string;
  channelName: string;
  youtubeChannelId: string;
  subscriberVisibility: string;
  subscriberCount: number | null;
  channelIcp: unknown;
  instagramUrl: string | null;
  twitterUrl: string | null;
  tiktokUrl: string | null;
  emails: { id: string }[];
};

const select = Prisma.validator<Prisma.CreatorSelect>()({
  id: true,
  channelName: true,
  youtubeChannelId: true,
  subscriberVisibility: true,
  subscriberCount: true,
  channelIcp: true,
  instagramUrl: true,
  twitterUrl: true,
  tiktokUrl: true,
  /* Same emails `USABLE_CONTACT` accepts: a blank address, an INVALID /
     NOT_FOUND one, or somebody else's address is not a way to reach anybody. */
  emails: {
    where: {
      verificationStatus: { notIn: ["INVALID", "NOT_FOUND"] },
      isThirdParty: false,
      emailAddress: { not: "" },
    },
    select: { id: true },
    take: 1,
  },
});

async function scan(): Promise<{ total: number; unmatchable: Candidate[] }> {
  let cursor: string | null = null;
  let total = 0;
  const unmatchable: Candidate[] = [];
  for (;;) {
    const rows: ScannedRow[] = await prisma.creator.findMany({
      where: cursor ? { hidden: false, id: { gt: cursor } } : { hidden: false },
      orderBy: { id: "asc" },
      take: SCAN_PAGE,
      select,
    });
    if (rows.length === 0) break;
    total += rows.length;
    for (const row of rows) {
      const candidate = classify(row);
      if (candidate.reasons.length > 0) unmatchable.push(candidate);
    }
    cursor = rows[rows.length - 1].id;
  }
  return { total, unmatchable };
}

function breakdown(rows: Candidate[]) {
  const counts = new Map<UnmatchableReason, number>();
  for (const row of rows) {
    for (const reason of row.reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}

/**
 * Re-read the channel and store what the catalog source says now. Returns the
 * fresh row, or null when the source did not return the channel (deleted or
 * private) — in which case nothing is guessed.
 */
async function reread(
  rows: Candidate[],
  client: Awaited<ReturnType<typeof createCatalogClient>>,
): Promise<Map<string, Candidate>> {
  const fresh = new Map<string, Candidate>();
  for (let index = 0; index < rows.length; index += BATCH) {
    const batch = rows.slice(index, index + BATCH);
    let channels;
    try {
      channels = await client.listChannels(batch.map((row) => row.youtubeChannelId));
    } catch (error) {
      if (error instanceof YouTubeApiError && error.code === "QUOTA") {
        console.error("stopped: the catalog source spent its quota; run again after it resets.");
        break;
      }
      throw error;
    }
    const byId = new Map(channels.map((channel) => [channel.id, channel]));
    for (const row of batch) {
      const channel = byId.get(row.youtubeChannelId);
      if (!channel) continue;
      const updated = { ...row, subscriberVisibility: channel.subscriberVisibility, subscriberCount: channel.subscriberCount };
      fresh.set(
        row.id,
        classify({
          ...updated,
          channelIcp: row.channelIcp,
          emails: row.emails,
        }),
      );
    }
    console.log(`re-read ${Math.min(index + BATCH, rows.length)}/${rows.length}`);
  }
  return fresh;
}

async function main() {
  const limit = takeLimit();
  const write = apply();
  /* Pruning is a separate mode: it deletes rows, so it must not be mixed with a
     diagnostic pass that a person is still reading. */
  if (process.argv.includes("--delete-above")) {
    await pruneAboveCeiling(write, limit);
    return;
  }
  const { total, unmatchable } = await scan();
  console.log(`${total} visible channel(s); ${unmatchable.length} not matchable for ICP`);
  if (unmatchable.length === 0) return;

  const counts = breakdown(unmatchable);
  console.log("reasons (a channel can fail several at once):");
  for (const [reason, count] of counts) console.log(`  ${count.toString().padStart(6)}  ${REASON_LABEL[reason]}`);

  const rereadable = unmatchable.filter((row) => repairableByReread(row.reasons));
  const candidates = limit > 0 ? rereadable.slice(0, limit) : rereadable;
  console.log(`${rereadable.length} repair(s) possible by re-reading the subscriber count`);
  if (candidates.length === 0 || !write) {
    if (candidates.length > 0 && !write) console.log("dry run: pass --apply to re-read and store those channels.");
    printRemainder(unmatchable);
    return;
  }

  const client = await createCatalogClient(fetch, { readCountry: false });
  const fresh = await reread(candidates, client);

  let fixed = 0;
  let stillUnknown = 0;
  let discovered = 0;
  for (const row of candidates) {
    const next = fresh.get(row.id);
    if (!next) continue;
    const remaining = next.reasons;
    if (remaining.length === 0) fixed += 1;
    else if (remaining.includes("subscribers-unknown")) stillUnknown += 1;
    else discovered += 1;
    await prisma.creator.update({
      where: { id: row.id },
      data: {
        subscriberCount: next.subscriberCount,
        subscriberVisibility: next.subscriberVisibility as "PUBLIC" | "HIDDEN" | "UNAVAILABLE",
      },
    });
  }

  console.log(`now matchable: ${fixed}`);
  console.log(`count still hidden after the re-read: ${stillUnknown}`);
  console.log(`count appeared, but outside the band (or another check fails): ${discovered}`);

  const remaining = unmatchable.filter((row) => !candidates.some((candidate) => candidate.id === row.id));
  printRemainder(remaining);
}

/** The remedy for a reason a re-read cannot settle. Absent means "by design". */
const REASON_NEXT_STEP: Partial<Record<UnmatchableReason, string>> = {
  "no-contact": "npm run db:backfill-contacts",
  "no-icp": "npm run db:backfill-icp",
};

function printRemainder(rows: Candidate[]) {
  if (rows.length === 0) return;
  console.log("still unmatched, and why — a re-read does not settle these:");
  const counts = breakdown(rows);
  for (const [reason, count] of counts) {
    console.log(`  ${count.toString().padStart(6)}  ${REASON_LABEL[reason]}`);
    const step = REASON_NEXT_STEP[reason];
    if (step) console.log(`          next: ${step}`);
  }
  const banded = counts.some(([reason]) => reason === "subscribers-too-few" || reason === "subscribers-too-many");
  if (banded) console.log("  the out-of-band ones cannot enter the ICP catalog by design.");
}

const DELETE_BATCH = 100;

function chunk<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) chunks.push(values.slice(index, index + size));
  return chunks;
}

/**
 * Remove the channels the ICP catalog can never propose: public, countable, and
 * past `ICP_MAX_SUBSCRIBERS`. They are a permanent "not matchable" that no
 * re-read can change, so keeping them only inflates the card and the storage.
 *
 * `JobItem.creator` has no cascade (`lib/creators/contact.ts` detaches it the
 * same way before deleting one channel), so the items are cleared first; emails,
 * list memberships and ICP matches fall with the creator.
 */
async function pruneAboveCeiling(write: boolean, limit: number) {
  const rows = await prisma.creator.findMany({
    where: { hidden: false, subscriberVisibility: "PUBLIC", subscriberCount: { gt: ICP_MAX_SUBSCRIBERS } },
    select: { id: true, channelName: true, youtubeChannelId: true, subscriberCount: true, discoverySource: true },
    orderBy: { subscriberCount: "desc" },
    take: limit > 0 ? limit : undefined,
  });
  console.log(`${rows.length} channel(s) above the ${ICP_MAX_SUBSCRIBERS} ceiling`);
  if (rows.length === 0) return;

  for (const row of rows.slice(0, 50)) {
    console.log(`  ${(row.subscriberCount ?? 0).toString().padStart(12)}  ${row.channelName}  (${row.discoverySource})`);
  }
  if (rows.length > 50) console.log(`  … and ${rows.length - 50} more`);

  if (!write) {
    console.log("dry run: nothing deleted. Pass --apply to remove these channels.");
    return;
  }

  let deleted = 0;
  for (const ids of chunk(rows.map((row) => row.id), DELETE_BATCH)) {
    await prisma.$transaction(async (tx) => {
      await tx.jobItem.updateMany({ where: { creatorId: { in: ids } }, data: { creatorId: null } });
      await tx.creator.deleteMany({ where: { id: { in: ids } } });
    });
    deleted += ids.length;
    console.log(`deleted ${deleted}/${rows.length}`);
  }
  console.log(`done: ${deleted} channel(s) deleted. The dashboard card refreshes within a minute.`);
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "repair failed");
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
