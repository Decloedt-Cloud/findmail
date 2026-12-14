import { Prisma } from "@prisma/client";
import "../lib/load-env";
import { USABLE_CONTACT, countsAsUsableContact } from "../lib/creators/contact";
import { prisma } from "../lib/db";
import { fetchPublicPage, fetchPublicText } from "../lib/email/crawl";
import { EmailDiscoveryService } from "../lib/email/discovery";
import { hunterProviderFromEnv } from "../lib/email/providers";
import { applyEmailOutcome } from "../lib/jobs/discover";

/**
 * Crawl public websites / About / hubs for creators with no usable contact
 * (email, Instagram, X, or TikTok). Same pipeline as Email Finder.
 *
 * Usage:
 *   npm run db:backfill-contacts
 *   npm run db:backfill-contacts -- --limit=50
 *   npm run db:backfill-contacts -- --limit=20 --dry-run
 *   npm run db:backfill-contacts -- --limit=20 --verbose
 */

function takeLimit(): number {
  const flagged = process.argv.find((arg) => arg.startsWith("--limit="))?.slice("--limit=".length);
  const bare = process.argv.slice(2).find((arg) => /^\d+$/.test(arg));
  const parsed = Number(flagged ?? bare);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

function dryRun(): boolean {
  return process.argv.includes("--dry-run");
}

function verbose(): boolean {
  return process.argv.includes("--verbose") || process.argv.includes("-v");
}

function discoveryService() {
  const hunter = hunterProviderFromEnv({
    provider: process.env.CONTACT_PROVIDER,
    apiKey: process.env.CONTACT_SEARCH_API_KEY,
  });
  return new EmailDiscoveryService({
    maxPages: Number(process.env.MAX_PAGES_PER_DOMAIN || 10),
    fetchPage: fetchPublicPage,
    fetchText: fetchPublicText,
    licensedLookup: hunter.configured ? (domain) => hunter.findByDomain(domain) : undefined,
  });
}

/**
 * What the queue is drawn from, printed when it comes back empty.
 *
 * "0 creator(s) without a usable public contact" is a true sentence that answers
 * nothing: an empty catalog, a catalog where everything is contactable, and a
 * query that cannot see the rows all print the same line. The split says which
 * one happened, and the third count is the decisive one — a channel with no
 * address but a website is exactly what this script exists to crawl.
 */
async function describeCatalog() {
  const noSite: Prisma.CreatorWhereInput = {
    OR: [{ officialWebsiteUrl: null }, { officialWebsiteUrl: "" }],
  };
  const [visible, withContact, siteOnly, nothing] = await Promise.all([
    prisma.creator.count({ where: { hidden: false } }),
    prisma.creator.count({ where: { hidden: false, AND: [USABLE_CONTACT] } }),
    prisma.creator.count({
      where: { hidden: false, AND: [{ NOT: USABLE_CONTACT }, { NOT: noSite }] },
    }),
    prisma.creator.count({
      where: { hidden: false, AND: [{ NOT: USABLE_CONTACT }, noSite] },
    }),
  ]);
  console.log(`  visible channels: ${visible}`);
  console.log(`  with a usable contact: ${withContact}`);
  console.log(`  no contact, but a website to crawl: ${siteOnly}`);
  console.log(`  no contact and no website: ${nothing}`);
  if (siteOnly > 0) {
    console.log("  the site-backed ones should be in the queue above: the filter is the bug, not the catalog.");
  }
}

async function main() {
  const limit = takeLimit();
  const preview = dryRun();
  const logEach = verbose();

  const creators = await prisma.creator.findMany({
    where: { hidden: false, NOT: USABLE_CONTACT },
    select: {
      id: true,
      channelName: true,
      youtubeChannelId: true,
      description: true,
      channelUrl: true,
      officialWebsiteUrl: true,
      emailSearchStatus: true,
    },
    orderBy: { discoveredAt: "asc" },
    ...(limit ? { take: limit } : {}),
  });

  console.log(
    `${creators.length} creator(s) without a usable public contact` +
      (limit ? ` (limit ${limit})` : "") +
      (preview ? " · dry-run" : ""),
  );
  if (creators.length === 0) {
    await describeCatalog();
    return;
  }

  if (preview) {
    for (const creator of creators) {
      console.log(
        `would-scan ${creator.youtubeChannelId} · ${creator.channelName}` +
          ` · ${creator.emailSearchStatus}` +
          (creator.officialWebsiteUrl ? ` · ${creator.officialWebsiteUrl}` : " · no website"),
      );
    }
    console.log(`dry run done: ${creators.length} would be scanned. Re-run without --dry-run to crawl.`);
    return;
  }

  const discovery = discoveryService();
  let filled = 0;
  let stillEmpty = 0;
  let failed = 0;

  for (let index = 0; index < creators.length; index += 1) {
    const creator = creators[index]!;
    try {
      const outcome = await discovery.discover({
        description: creator.description,
        channelUrl: creator.channelUrl,
        existingWebsite: creator.officialWebsiteUrl,
        /* Without the name the ownership check cannot fire, and an address
           harvested from a venue's page about the creator stays `HIGH`. */
        channelName: creator.channelName,
      });
      await applyEmailOutcome(creator.id, outcome.website, outcome.emails, outcome.socials);

      const refreshed = await prisma.creator.findUnique({
        where: { id: creator.id },
        select: {
          instagramUrl: true,
          twitterUrl: true,
          tiktokUrl: true,
          /* Every stored address, so the same predicate as `USABLE_CONTACT`
             decides success. A narrower select here counted a third-party
             address as filled, while the catalog still refused it. */
          emails: {
            select: { emailAddress: true, verificationStatus: true, isThirdParty: true },
          },
        },
      });
      const reachable = Boolean(
        refreshed &&
          countsAsUsableContact({
            instagramUrl: refreshed.instagramUrl,
            twitterUrl: refreshed.twitterUrl,
            tiktokUrl: refreshed.tiktokUrl,
            emails: refreshed.emails,
          }),
      );
      if (reachable) {
        filled += 1;
        if (logEach) {
          console.log(
            `filled ${creator.youtubeChannelId} · ${creator.channelName}` +
              ` · emails=${outcome.emails.length}` +
              (outcome.socials.instagram || outcome.socials.twitter || outcome.socials.tiktok
                ? ` · socials`
                : ""),
          );
        }
      } else {
        stillEmpty += 1;
        if (logEach) {
          console.log(`empty ${creator.youtubeChannelId} · ${creator.channelName}`);
        }
      }
    } catch (error) {
      failed += 1;
      console.error(
        `failed ${creator.youtubeChannelId} · ${creator.channelName}: ` +
          (error instanceof Error ? error.message.slice(0, 300) : "unknown"),
      );
    }

    if ((index + 1) % 10 === 0 || index + 1 === creators.length) {
      console.log(`progress ${index + 1}/${creators.length} (filled ${filled}, empty ${stillEmpty}, failed ${failed})`);
    }
  }

  console.log(`done: ${filled} filled, ${stillEmpty} still empty, ${failed} failed`);
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "backfill failed");
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
