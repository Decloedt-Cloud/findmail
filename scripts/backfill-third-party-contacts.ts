import "../lib/load-env";
import { prisma } from "../lib/db";
import { USABLE_CONTACT } from "../lib/creators/contact";
import { isFreeMailHost, isPlatformHost } from "../lib/email/website";

/**
 * Flag the stored addresses that belong to somebody else.
 *
 * `USABLE_CONTACT` now refuses an address marked `isThirdParty`, so a channel
 * whose only contact is a platform's inbox is no longer proposable. The column
 * is written by the crawl, which fixes new rows only — `applyEmailOutcome` skips
 * an address that already exists, so a stored row never changes on its own.
 * This is the missing half for the rows already in the table.
 *
 * What it can settle without a crawl, and what it cannot:
 *
 *   - **Settled here**: the mailbox sits on a host that belongs to a service —
 *     `service@paypal.com`, `support@etsy.com`, `help@docs.google.com`. The
 *     domain alone decides, so no page is read.
 *   - **Not settled here**: an address on the *host's* domain read from a page
 *     about the creator that the host owns — `billetterie@casinodeparis.fr` for
 *     a channel whose stored site is the venue's event page. Deciding that
 *     needs the site's root title (`isThirdPartyPage`), which is a crawl. The
 *     shortener backfill marks them when it re-reads a row; the rest wait for
 *     the crawl they already need.
 *
 * Idempotent: only `isThirdParty: false` rows are read and only `true` is
 * written, so a second run finds nothing unless the platform list grew.
 *
 * Usage:
 *   npm run db:backfill-third-party -- --dry-run
 *   npm run db:backfill-third-party -- --verbose
 *   npm run db:backfill-third-party -- --limit=100
 */

function numericFlag(name: string): number {
  const raw = process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

function has(flag: string): boolean {
  return process.argv.includes(`--${flag}`);
}

/** Domain of an address, lowercased. Empty when it is not a usable address. */
function domainOf(address: string) {
  return (address.split("@")[1] ?? "").trim().toLowerCase();
}

async function main() {
  const limit = numericFlag("limit");
  const preview = has("dry-run");
  const logEach = has("verbose");

  const rows = await prisma.emailContact.findMany({
    where: {
      isThirdParty: false,
      verificationStatus: { notIn: ["INVALID", "NOT_FOUND"] },
    },
    select: {
      id: true,
      normalizedEmail: true,
      verificationStatus: true,
      creator: { select: { id: true, channelName: true, youtubeChannelId: true } },
    },
    orderBy: { discoveredAt: "asc" },
  });

  const targets = rows
    .map((row) => ({ row, domain: domainOf(row.normalizedEmail) }))
    .filter(({ domain }) => isPlatformHost(domain))
    .slice(0, limit > 0 ? limit : undefined);

  console.log(
    `${rows.length} contact(s) could still claim a third party's address · ${targets.length} sit on a platform host` +
      (limit > 0 ? ` (limit ${limit})` : "") +
      (preview ? " · dry-run" : ""),
  );
  console.log(
    "  (a host-owned address read from a page about the creator needs a crawl; this pass does not read pages)",
  );

  if (targets.length === 0) {
    console.log("Nothing to flag: no stored address sits on a service's own domain.");
    return;
  }

  /* Grouped by domain: a list of forty `support@…` lines hides the one pattern
     worth looking at, and this is a repair someone reads before trusting it. */
  const byDomain = new Map<string, { row: (typeof targets)[number]["row"]; channelName: string }[]>();
  for (const { row, domain } of targets) {
    const list = byDomain.get(domain) ?? [];
    list.push({ row, channelName: row.creator.channelName });
    byDomain.set(domain, list);
  }
  for (const [domain, list] of [...byDomain.entries()].sort((a, b) => b[1].length - a[1].length)) {
    console.log(`${domain}: ${list.length} address(es)`);
    if (logEach || byDomain.size <= 12) {
      for (const { row, channelName } of list.slice(0, logEach ? undefined : 3)) {
        console.log(
          `  ${preview ? "would-flag" : "flag"} ${row.normalizedEmail} · ${row.verificationStatus} · ${channelName}` +
            ` · ${row.creator.youtubeChannelId}`,
        );
      }
      if (!logEach && list.length > 3) console.log(`  … ${list.length - 3} more`);
    }
  }

  const creatorIds = [...new Set(targets.map(({ row }) => row.creator.id))];

  if (preview) {
    const stillUsable = await prisma.creator.count({
      where: { id: { in: creatorIds }, AND: [USABLE_CONTACT] },
    });
    console.log(
      `\ndry run done: ${targets.length} contact(s) across ${creatorIds.length} creator(s) would be flagged. ` +
        `${creatorIds.length - stillUsable} of those would lose their last usable contact and stop being proposable. ` +
        "Nothing was saved.",
    );
    return;
  }

  const flagged = await prisma.emailContact.updateMany({
    where: { id: { in: targets.map(({ row }) => row.id) } },
    data: { isThirdParty: true },
  });

  /* Asked after the write, so the number is the outcome rather than a forecast. */
  const stillUsable = await prisma.creator.count({
    where: { id: { in: creatorIds }, AND: [USABLE_CONTACT] },
  });

  console.log(
    `\nflagged ${flagged.count} contact(s) across ${creatorIds.length} creator(s). ` +
      `${creatorIds.length - stillUsable} creator(s) no longer have a usable contact and left the proposable pool. ` +
      `Rows are kept, and so is every verification status.`,
  );
  if (rows.some((row) => isFreeMailHost(domainOf(row.normalizedEmail)))) {
    console.log("Free mail stays usable: a `gmail.com` address the creator published is still theirs.");
  }
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "backfill failed");
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
