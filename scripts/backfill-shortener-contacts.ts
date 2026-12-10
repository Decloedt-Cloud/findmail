import "../lib/load-env";
import { prisma } from "../lib/db";
import { fetchPublicPage, fetchPublicText } from "../lib/email/crawl";
import { EmailDiscoveryService } from "../lib/email/discovery";
import { claimsFreeMailAsOwnDomain, verdictFromResolvedSite } from "../lib/email/reconcile";
import { isFreeMailHost, isShortenerHost } from "../lib/email/website";
import { hunterProviderFromEnv } from "../lib/email/providers";

/**
 * Reclassify the contacts that a shortened link made look wrong.
 *
 * A shortener was stored as `officialWebsiteUrl`, so the crawl followed the
 * redirect but compared the address it found to `bit.ly`. A real contact on the
 * destination site was therefore stored `LOW`, never `HIGH`. Measured: 139 rows,
 * 29 of them holding a contact in that state.
 *
 * The pipeline now compares to where the link lands. **That fixes new rows
 * only.** `applyEmailOutcome` deliberately skips an address that already exists
 * — it records a `dedupEvent` and moves on — so no stored `confidenceStatus`
 * ever changes on a re-crawl. This script is the missing half: it re-reads each
 * row and reconciles the contacts it already holds.
 *
 * Scope, deliberately narrow:
 *   - the stored website must be a shortener (the product's own list);
 *   - at least one contact must still be unconfirmed, `DISCOVERED` or
 *     `SYNTAX_VALID`. A `VERIFIED` address was confirmed by a provider and is
 *     not second-guessed here, and an `INVALID`/`NOT_FOUND` one is settled.
 *   - only `confidenceStatus`, `isOnOfficialDomain`, `verificationStatus` and
 *     `sourceUrl` are written. The published short link stays: it is what the
 *     channel actually wrote.
 *
 * Idempotent: once a contact is `HIGH` it no longer matches the selection, so a
 * second run has nothing left to do. A shortener that does not resolve leaves
 * the row untouched and eligible, which is the honest outcome — it is still
 * unknown, not repaired.
 *
 * Usage:
 *   npm run db:backfill-shortener-contacts
 *   npm run db:backfill-shortener-contacts -- --limit=20 --dry-run
 *   npm run db:backfill-shortener-contacts -- --limit=20 --verbose
 */

const RECONCILABLE: string[] = ["DISCOVERED", "SYNTAX_VALID"];

function numericFlag(name: string): number {
  const raw = process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

function has(flag: string): boolean {
  return process.argv.includes(`--${flag}`);
}

/**
 * Repair the contacts a mail provider made look official. No network.
 *
 * `isOnOfficialDomain` claims the address sits on the host of the creator's own
 * site. An address on `gmail.com` therefore claims that gmail.com is that site —
 * impossible, whatever the crawl said. This clears the claim for the addresses
 * a crawl can never legitimately produce, and leaves the verification status
 * alone: a provider that confirmed the mailbox still did.
 *
 * Exists because a backfill run wrote this state before the upstream fix: a
 * bare-domain reader took `m4ucover@gmail.com` for the site `gmail.com`, so that
 * address looked on-domain and rose to `HIGH`. Re-crawling would repair most of
 * them, but a crawl that fails to reproduce the address would leave the wrong
 * claim standing. This does not depend on the crawl.
 */
async function repairFreeMailFlags(preview: boolean, limit: number): Promise<number> {
  const rows = await prisma.emailContact.findMany({
    where: { isOnOfficialDomain: true, verificationStatus: { notIn: ["INVALID", "NOT_FOUND"] } },
    select: {
      id: true,
      normalizedEmail: true,
      confidenceStatus: true,
      isOnOfficialDomain: true,
      creator: { select: { youtubeChannelId: true, channelName: true, officialWebsiteUrl: true } },
    },
  });
  const wrong = rows.filter((row) =>
    claimsFreeMailAsOwnDomain({
      normalizedEmail: row.normalizedEmail,
      isOnOfficialDomain: row.isOnOfficialDomain,
    }),
  );
  const targets = wrong.slice(0, limit > 0 ? limit : undefined);

  console.log(`\n${wrong.length} contact(s) claim a mail provider as their official domain`);
  if (targets.length === 0) {
    console.log("Nothing to repair on that side.");
    return 0;
  }
  for (const row of targets) {
    console.log(
      `${preview ? "would-clear" : "clear"} ${row.normalizedEmail} · ${row.confidenceStatus} → LOW` +
        ` · ${row.creator.channelName}` +
        (isFreeMailHost(row.creator.officialWebsiteUrl ?? "")
          ? ` · site stocké ${row.creator.officialWebsiteUrl}`
          : ""),
    );
    if (preview) continue;
    await prisma.emailContact.update({
      where: { id: row.id },
      data: { isOnOfficialDomain: false, confidenceStatus: "LOW" },
    });
  }
  console.log(
    preview
      ? `dry run: ${targets.length} would be cleared.`
      : `cleared ${targets.length} contact(s). Their verification status is untouched.`,
  );
  return targets.length;
}

/**
 * `allowLicensedLookup` is off in preview: a dry-run must have no side effect,
 * and a licensed provider lookup is billed. The verdict only needs the crawl —
 * it compares a stored address to where the site resolved — so a preview can
 * skip the paid path and reach the same answer.
 */
function discoveryService(allowLicensedLookup: boolean) {
  const hunter = hunterProviderFromEnv({
    provider: process.env.CONTACT_PROVIDER,
    apiKey: process.env.CONTACT_SEARCH_API_KEY,
  });
  return new EmailDiscoveryService({
    maxPages: Number(process.env.MAX_PAGES_PER_DOMAIN || 10),
    fetchPage: fetchPublicPage,
    fetchText: fetchPublicText,
    licensedLookup:
      allowLicensedLookup && hunter.configured ? (domain) => hunter.findByDomain(domain) : undefined,
  });
}

async function main() {
  const limit = numericFlag("limit");
  const preview = has("dry-run");
  const logEach = has("verbose");

  /* Runs first and in every mode: the bad state is wrong on its own, without
     any crawl, and leaving it in place would keep polluting the metric. */
  await repairFreeMailFlags(preview, limit);

  /* The shortener list is a product constant, not a SQL predicate: read the
     candidate rows, then filter with the same function the pipeline uses. */
  const rows = await prisma.creator.findMany({
    where: { officialWebsiteUrl: { not: null }, hidden: false },
    select: {
      id: true,
      channelName: true,
      youtubeChannelId: true,
      description: true,
      channelUrl: true,
      officialWebsiteUrl: true,
      emails: {
        select: { id: true, normalizedEmail: true, confidenceStatus: true, verificationStatus: true },
      },
    },
  });

  const targets = rows
    .filter((row) => isShortenerHost(row.officialWebsiteUrl ?? ""))
    .filter((row) => row.emails.some((email) => RECONCILABLE.includes(email.verificationStatus)))
    .slice(0, limit > 0 ? limit : undefined);

  const shortenerRows = rows.filter((row) => isShortenerHost(row.officialWebsiteUrl ?? "")).length;
  console.log(
    `${shortenerRows} creator(s) store a shortened link · ${targets.length} hold an unconfirmed contact to reconcile` +
      (limit > 0 ? ` (limit ${limit})` : "") +
      (preview ? " · dry-run" : ""),
  );

  if (targets.length === 0) {
    console.log("Nothing to reconcile: a shortener with no unconfirmed contact is either already right or still unresolved.");
    return;
  }

  /* The preview crawls. It used to only list the rows, which says nothing about
     what will be written — and a short link's destination is the whole question.
     Previewing the verdicts is the only way to see the change before it lands. */
  if (preview) {
    console.log("dry-run: each row is read and resolved, then the pending write is shown. Nothing is saved.");
  }

  const discovery = discoveryService(!preview);

  /* Read every row first, write afterwards.
     Two passes so a landing that *many distinct links* share can be recognised
     before anything is written from it: eight unrelated short links pointing at
     one page means the crawl is not distinguishing them, and a per-creator
     verdict taken from that page is not evidence about any of them. */
  type Attempt = {
    row: (typeof targets)[number];
    landing: string | null;
    chain: string[];
    thirdParty: boolean;
    promotions: { id: string; email: string; from: string; to: "HIGH"; isOnOfficialDomain: boolean }[];
    error: string | null;
  };

  const attempts: Attempt[] = [];
  for (let index = 0; index < targets.length; index += 1) {
    const row = targets[index]!;
    try {
      const outcome = await discovery.discover({
        description: row.description,
        channelUrl: row.channelUrl,
        existingWebsite: row.officialWebsiteUrl,
        channelName: row.channelName,
        /* Ask about the link we stored, not the one the description names
           today — the whole point is where *this* pointer lands. */
        forceWebsite: row.officialWebsiteUrl,
      });

      const promotions: Attempt["promotions"] = [];
      for (const stored of row.emails) {
        if (!RECONCILABLE.includes(stored.verificationStatus)) continue;
        const verdict = verdictFromResolvedSite({
          normalizedEmail: stored.normalizedEmail,
          resolvedWebsiteUrl: outcome.website.resolvedWebsiteUrl,
          thirdPartyPage: outcome.website.thirdPartyPage,
        });
        /* `null` is "no promotion justified". Never a demotion: the only
           deterministic demotion is the free-mail pass above. */
        if (!verdict) continue;
        if (stored.confidenceStatus === verdict.confidenceStatus) continue;
        promotions.push({
          id: stored.id,
          email: stored.normalizedEmail,
          from: stored.confidenceStatus,
          to: verdict.confidenceStatus,
          isOnOfficialDomain: verdict.isOnOfficialDomain,
        });
      }

      attempts.push({
        row,
        landing: outcome.website.resolvedWebsiteUrl,
        chain: outcome.website.resolvedChain,
        thirdParty: outcome.website.thirdPartyPage,
        promotions,
        error: null,
      });
    } catch (error) {
      attempts.push({
        row,
        landing: null,
        chain: [],
        thirdParty: false,
        promotions: [],
        error: error instanceof Error ? error.message.slice(0, 300) : "unknown",
      });
    }

    if ((index + 1) % 10 === 0 || index + 1 === targets.length) {
      console.log(`crawled ${index + 1}/${targets.length}`);
    }
  }

  /* How many distinct links point at the same host. One or two is a creator who
     publishes several links to their own site; a crowd is the signature of
     something in front of the network answering for all of them. */
  const CLUSTER_LIMIT = 3;
  const linksByHost = new Map<string, Set<string>>();
  for (const attempt of attempts) {
    if (!attempt.landing) continue;
    let host = "";
    try {
      host = new URL(attempt.landing).hostname.replace(/^www\./, "");
    } catch {
      continue;
    }
    const links = linksByHost.get(host) ?? new Set<string>();
    links.add(attempt.row.officialWebsiteUrl ?? "");
    linksByHost.set(host, links);
  }
  const crowded = new Set<string>();
  for (const [host, links] of linksByHost) {
    if (links.size >= CLUSTER_LIMIT) crowded.add(host);
  }
  if (crowded.size > 0) {
    for (const host of crowded) {
      console.log(
        `\nwarning: ${linksByHost.get(host)?.size} different stored links landed on ${host}.` +
          `\n  The crawl cannot tell them apart, so none of them is treated as this creator's site.` +
          `\n  Diagnose with: npm run probe:site -- <link>`,
      );
    }
    console.log("");
  }

  let upgraded = 0;
  let unchanged = 0;
  let skipped = 0;
  let failed = 0;
  let held = 0;

  for (const attempt of attempts) {
    const { row } = attempt;
    if (attempt.error) {
      failed += 1;
      console.error(`failed ${row.youtubeChannelId} · ${row.channelName}: ${attempt.error}`);
      continue;
    }

    /* The published link, then every redirect it took, ending at the page that
       answered. One line that shows who sent the request where. */
    const trail =
      attempt.chain.length > 1
        ? attempt.chain.join(" → ")
        : `${row.officialWebsiteUrl} → ${attempt.landing ?? "null"}`;

    /**
     * A shortener that never resolved is an absence of evidence, not a verdict.
     * Writing here would compare a real contact to `bit.ly` and overwrite a
     * correct `HIGH` with `LOW` — which is exactly what a run did to six
     * legitimate contacts before this guard existed.
     */
    if (attempt.landing === null) {
      skipped += 1;
      if (logEach || preview) {
        console.log(`skipped ${row.youtubeChannelId} · ${row.channelName} (${trail}; nothing overwritten)`);
      }
      continue;
    }

    let host = "";
    try {
      host = new URL(attempt.landing).hostname.replace(/^www\./, "");
    } catch {
      host = "";
    }
    if (host && crowded.has(host)) {
      held += 1;
      console.log(
        `held ${row.youtubeChannelId} · ${row.channelName} (${trail}; a page ${linksByHost.get(host)?.size} links share is not evidence about this one)`,
      );
      continue;
    }

    /* Written only now, from the verdicts the crawl produced. */
    for (const promotion of attempt.promotions) {
      if (!preview) {
        await prisma.emailContact.update({
          where: { id: promotion.id },
          data: {
            confidenceStatus: promotion.to,
            isOnOfficialDomain: promotion.isOnOfficialDomain,
          },
        });
      }
      upgraded += 1;
      if (logEach || preview) {
        console.log(
          `  ${preview ? "would-write" : "wrote"} ${promotion.email}: ${promotion.from} → ${promotion.to} · ${attempt.landing}`,
        );
      }
    }

    if (attempt.promotions.length === 0) {
      unchanged += 1;
      if (logEach || preview) {
        console.log(
          `${preview ? "would-leave" : "unchanged"} ${row.youtubeChannelId} · ${row.channelName}` +
            ` (${trail}; no stored contact qualifies for promotion)`,
        );
      }
    } else if (logEach || preview) {
      console.log(
        `${preview ? "would-reconcile" : "reconciled"} ${row.youtubeChannelId} · ${row.channelName} · ${attempt.promotions.length} contact(s) · ${trail}`,
      );
    }
  }

  console.log(
    preview
      ? `dry run done: ${upgraded} contact(s) would be promoted, ${unchanged} row(s) would stay as they are, ` +
          `${skipped} skipped (site never reached — nothing would be overwritten), ` +
          `${held} held (landing shared by several links), ${failed} failed. Nothing was saved.`
      : `done: ${upgraded} contact(s) reconciled, ${unchanged} row(s) unchanged, ` +
          `${skipped} skipped (site never reached — nothing overwritten), ` +
          `${held} held (landing shared by several links), ${failed} failed`,
  );
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "backfill failed");
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
