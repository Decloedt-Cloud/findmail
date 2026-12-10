import "../lib/load-env";
import { prisma } from "../lib/db";
import { countsAsUsableContact } from "../lib/creators/contact";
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
    /* Always a sample. The first version printed addresses only when the batch
       spanned twelve domains or fewer, so a run with fifteen domains showed
       counts and not one mailbox — while 61 of 126 sat on `skool.com`, exactly
       the pattern worth reading before trusting the rest. */
    for (const { row, channelName } of list.slice(0, logEach ? list.length : 3)) {
      console.log(
        `  ${preview ? "would-flag" : "flag"} ${row.normalizedEmail} · ${row.verificationStatus} · ${channelName}` +
          ` · ${row.creator.youtubeChannelId}`,
      );
    }
    if (!logEach && list.length > 3) console.log(`  … ${list.length - 3} more (--verbose to see them)`);
  }

  const creatorIds = [...new Set(targets.map(({ row }) => row.creator.id))];

  /**
   * Who stops being proposable, computed from the rows themselves rather than
   * read back from the database.
   *
   * Reading it back was the bug: before the write every row still says
   * `isThirdParty: false`, so `USABLE_CONTACT` counted all of them and the
   * answer was always "nobody" — a forecast structurally unable to be wrong.
   * Here each creator is asked what it would have *after* its addresses are
   * flagged, so a channel whose only contact is the platform's inbox shows up.
   */
  async function proposableAfterFlagging() {
    const flaggedIds = new Set(targets.map(({ row }) => row.id));
    const involved = await prisma.creator.findMany({
      where: { id: { in: creatorIds } },
      select: {
        id: true,
        channelName: true,
        youtubeChannelId: true,
        instagramUrl: true,
        twitterUrl: true,
        tiktokUrl: true,
        emails: {
          select: { id: true, verificationStatus: true, isThirdParty: true, emailAddress: true },
        },
      },
    });

    /**
     * Why a creator is still proposable after the flag, so the forecast can be
     * read instead of trusted.
     *
     * "0 would lose their contact" is the answer that needs the most proof: it
     * is also what a broken count prints. Naming the reason — a social profile,
     * or an address of their own — turns the zero into something a person can
     * check against the accounts they can see.
     */
    function reasonToStay(creator: (typeof involved)[number]) {
      const social = creator.instagramUrl
        ? "instagram"
        : creator.twitterUrl
          ? "twitter"
          : creator.tiktokUrl
            ? "tiktok"
            : null;
      const own = creator.emails.find(
        (email) =>
          !flaggedIds.has(email.id) &&
          email.verificationStatus !== "INVALID" &&
          email.verificationStatus !== "NOT_FOUND" &&
          Boolean(email.emailAddress?.trim()),
      );
      return social ? { via: `social:${social}` as const, detail: "" } : own ? { via: "own-email" as const, detail: own.emailAddress ?? "" } : null;
    }

    const kept = involved.flatMap((creator) => {
      const reachable = countsAsUsableContact({
        instagramUrl: creator.instagramUrl,
        twitterUrl: creator.twitterUrl,
        tiktokUrl: creator.tiktokUrl,
        emails: creator.emails.map((email) =>
          flaggedIds.has(email.id) ? { ...email, isThirdParty: true } : email,
        ),
      });
      if (!reachable) return [];
      const reason = reasonToStay(creator);
      return [{ creator, via: reason?.via ?? "unknown" as const, detail: reason?.detail ?? "" }];
    });

    return {
      reachable: kept,
      /** Their only contact was somebody else's: flagging removes them entirely. */
      droppedOut: involved.filter(
        (creator) => !kept.some((entry) => entry.creator.id === creator.id),
      ),
    };
  }

  /** Counted by reason, plus who falls out. Shown for the preview and the run. */
  function reportForecast(forecast: Awaited<ReturnType<typeof proposableAfterFlagging>>) {
    const byReason = new Map<string, number>();
    for (const entry of forecast.reachable) {
      const key = entry.via === "own-email" ? "an address of their own" : entry.via === "social:instagram" ? "an Instagram profile" : entry.via === "social:twitter" ? "an X profile" : entry.via === "social:tiktok" ? "a TikTok profile" : "an unresolved reason";
      byReason.set(key, (byReason.get(key) ?? 0) + 1);
    }
    for (const [reason, count] of [...byReason.entries()].sort((a, b) => b[1] - a[1])) {
      console.log(`  ${count} stay proposable on ${reason}`);
    }
    if (forecast.droppedOut.length > 0) {
      console.log(`  ${forecast.droppedOut.length} have nothing else and leave the proposable pool:`);
      for (const creator of forecast.droppedOut.slice(0, logEach ? undefined : 10)) {
        console.log(`    ${creator.youtubeChannelId} · ${creator.channelName}`);
      }
      if (!logEach && forecast.droppedOut.length > 10) {
        console.log(`    … ${forecast.droppedOut.length - 10} more (--verbose to see them)`);
      }
    } else {
      /* Said plainly, because a zero is the number a bug prints most easily. */
      console.log(
        "  none lose their last contact: every one of these creators keeps an address or a social profile.",
      );
    }
  }

  if (preview) {
    const forecast = await proposableAfterFlagging();
    console.log(
      `\ndry run done: ${targets.length} contact(s) across ${creatorIds.length} creator(s) would be flagged. ` +
        `${forecast.droppedOut.length} of those would lose their last usable contact and stop being proposable. ` +
        "Nothing was saved.",
    );
    reportForecast(forecast);
    return;
  }

  const flagged = await prisma.emailContact.updateMany({
    where: { id: { in: targets.map(({ row }) => row.id) } },
    data: { isThirdParty: true },
  });

  /* The same calculation as the preview, now describing what the write did. */
  const forecast = await proposableAfterFlagging();

  console.log(
    `\nflagged ${flagged.count} contact(s) across ${creatorIds.length} creator(s). ` +
      `${forecast.droppedOut.length} creator(s) no longer have a usable contact and left the proposable pool. ` +
      `Rows are kept, and so is every verification status.`,
  );
  reportForecast(forecast);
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
