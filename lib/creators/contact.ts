import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { ICP_MAX_SUBSCRIBERS, ICP_MIN_SUBSCRIBERS } from "@/lib/icp/audience";
import { logger } from "@/lib/logger";

const UNUSABLE_EMAIL = ["INVALID", "NOT_FOUND"] as const;

function filled(value: string | null | undefined) {
  return Boolean(value && value.trim());
}

/**
 * A creator an advertiser may be shown: someone we can write to *now*.
 *
 * The website is deliberately absent. `officialWebsiteUrl` is where an address
 * can be found, not an address — an advertiser cannot be invited through a
 * homepage, and Wayo only sends to a confirmed mailbox. Counting the site here
 * would list channels nobody can contact, which is what `pruneUnusableMatches`
 * exists to prevent. The crawl queue (`NOT: USABLE_CONTACT`) is the other side
 * of that choice: rows below this bar are exactly the ones still to be crawled.
 *
 * `isThirdParty` is refused for the same reason as a dead mailbox. An address
 * read on somebody else's page — a payment page's support inbox, a venue's box
 * office — is not a way to reach the creator. Measured: such a row stayed
 * proposable because the only bar was `INVALID`/`NOT_FOUND`, so an advertiser
 * could be offered a channel whose sole contact was the platform's help desk.
 */
export const USABLE_CONTACT: Prisma.CreatorWhereInput = {
  OR: [
    {
      emails: {
        some: {
          verificationStatus: { notIn: [...UNUSABLE_EMAIL] },
          isThirdParty: false,
          emailAddress: { not: "" },
        },
      },
    },
    { AND: [{ instagramUrl: { not: null } }, { NOT: { instagramUrl: "" } }] },
    { AND: [{ twitterUrl: { not: null } }, { NOT: { twitterUrl: "" } }] },
    { AND: [{ tiktokUrl: { not: null } }, { NOT: { tiktokUrl: "" } }] },
  ],
};

/**
 * Creators the ICP catalog can propose: public 5k–1M audience, channel ICP,
 * and a reachable contact (email or social). Same bar as catalog reuse.
 */
export const MATCHABLE_FOR_ICP: Prisma.CreatorWhereInput = {
  hidden: false,
  subscriberVisibility: "PUBLIC",
  subscriberCount: { gte: ICP_MIN_SUBSCRIBERS, lte: ICP_MAX_SUBSCRIBERS },
  channelIcp: { not: Prisma.DbNull },
  AND: [USABLE_CONTACT],
};

export function hasPublicContact(row: {
  instagramUrl?: string | null;
  twitterUrl?: string | null;
  tiktokUrl?: string | null;
  /** Count of emails that are not INVALID / NOT_FOUND. */
  emailCount?: number;
}) {
  return (row.emailCount ?? 0) > 0 || filled(row.instagramUrl) || filled(row.twitterUrl) || filled(row.tiktokUrl);
}

/** Statuses a mailbox cannot be written to, whatever the mailbox is. */
const DEAD_EMAIL_STATUS = new Set(["INVALID", "NOT_FOUND"]);

/**
 * `USABLE_CONTACT`, evaluated in memory on rows a caller already holds.
 *
 * Exists so a repair can answer "who stops being proposable if I flag these?"
 * *before* writing, instead of asking the database and reading its current
 * state back. The first version of that preview did the latter: it counted
 * `USABLE_CONTACT` before the write, every row still had `isThirdParty: false`,
 * and the answer was always "nobody loses their last contact" — a number that
 * could not move, printed with the authority of a measurement.
 *
 * Must stay in step with the predicate above: a status that is dead, an address
 * that is blank, or an address that belongs to somebody else is not a contact.
 */
export function countsAsUsableContact(row: {
  instagramUrl?: string | null;
  twitterUrl?: string | null;
  tiktokUrl?: string | null;
  emails: { verificationStatus: string; isThirdParty?: boolean | null; emailAddress?: string | null }[];
}) {
  const hasEmail = row.emails.some(
    (email) =>
      !DEAD_EMAIL_STATUS.has(email.verificationStatus) &&
      email.isThirdParty !== true &&
      filled(email.emailAddress),
  );
  return hasEmail || filled(row.instagramUrl) || filled(row.twitterUrl) || filled(row.tiktokUrl);
}

/**
 * A reason to keep the row, not a reason to show it.
 *
 * Broader than `hasPublicContact` by the public website, because a site is the
 * one entry point the contact crawl has (`EmailDiscoveryService` receives it as
 * `existingWebsite`). A creator whose only address bounced still has a homepage
 * that may publish another one, and deleting the row threw away the audience
 * profile, the domain verdict and the embedding with it — the expensive part —
 * while the next search paid to discover the same channel again.
 *
 * Every caller of this must be a cleanup or a keep/drop decision. Never a
 * proposability filter: see `USABLE_CONTACT`.
 */
export function hasContactPath(row: {
  officialWebsiteUrl?: string | null;
  instagramUrl?: string | null;
  twitterUrl?: string | null;
  tiktokUrl?: string | null;
  /** Count of emails that are not INVALID / NOT_FOUND. */
  emailCount?: number;
}) {
  return filled(row.officialWebsiteUrl) || hasPublicContact(row);
}

/**
 * How long a creator may still belong to the run that created it.
 *
 * `matchBudgetMs()` is the ceiling for one match run, and its own limit is 15
 * min — a run cannot outlive that, so a row younger than it may still be under
 * one. This is a statement about time, not a guess about which job is running.
 */
const HELD_BY_RUN_MS = 15 * 60 * 1000;

/**
 * How long a match run may still be in flight after it started.
 *
 * Its own clock caps the work at 15 min (`matchBudgetMs`), and the enrichment
 * steps after it add minutes. Past double that, the row is a corpse the worker
 * abandoned — a deploy kills the container and the row stays `RUNNING` until a
 * newer search supersedes it. The bound matters because the timestamp is the
 * start, not a pulse: a match job row is written when the run begins and when it
 * ends, with nothing in between.
 */
const MATCH_IN_FLIGHT_MS = 30 * 60 * 1000;

/**
 * True while a match may be resolving creators.
 *
 * This is the fact a background cleanup cannot see from the creator row: a match
 * spends ~40 s in its domain gate, and until the gate returns nothing links the
 * creators it is deciding on. Deleting one in that window takes a channel out of
 * a batch the advertiser is about to receive.
 */
async function matchRunInFlight(): Promise<boolean> {
  const running = await prisma.processingJob.count({
    where: {
      type: "MATCH_ICP_CHANNELS",
      status: "RUNNING",
      startedAt: { gte: new Date(Date.now() - MATCH_IN_FLIGHT_MS) },
    },
  });
  return running > 0;
}

/**
 * Whether a saved creator has an address an advertiser could write to.
 * Same bar as `USABLE_CONTACT`: INVALID / NOT_FOUND and a third party's
 * address do not count.
 */
export async function creatorHasUsableEmail(creatorId: string): Promise<boolean> {
  const creator = await prisma.creator.findUnique({
    where: { id: creatorId },
    select: {
      emails: {
        where: {
          verificationStatus: { notIn: [...UNUSABLE_EMAIL] },
          isThirdParty: false,
          emailAddress: { not: "" },
        },
        select: { id: true },
        take: 1,
      },
    },
  });
  return (creator?.emails.length ?? 0) > 0;
}

/**
 * Drop a creator when there is no way left to reach them.
 *
 * INVALID / NOT_FOUND emails do not count as contact, but a public website does
 * count as a way: it is where `EmailDiscoveryService` looks next. A missing
 * `channelIcp` does not count against the row either — the profile is a write the
 * ICP backfill still owns (`PENDING` is `channelIcp == null`), not a dead end, so
 * deleting a profiled-less row threw away a live contact and the row the backfill
 * was about to finish.
 *
 * A creator already linked to an ICP match is kept: the link is what the
 * advertiser sees, and removing the row behind it is data loss, not cleanup.
 */
export async function discardCreatorIfUnreachable(
  creatorId: string,
  options: {
    /**
     * The caller found this row in a shared pool instead of creating it. Nothing
     * then tells the caller who owns it, and two owners can be mid-flight:
     *
     *  - a run that created the row seconds ago and attaches its emails at the end
     *    (`HELD_BY_RUN_MS`). Deleting it left 20 selected channels with no link and
     *    failed the match on `IcpChannelMatch_creatorId_fkey`;
     *  - a match run resolving older rows right now (`matchRunInFlight`), which
     *    writes its links only once its domain gate returns.
     *
     * The ICP backfill, the email verifier and the invite-bounce ingestion pass
     * this: each reads creators it never created — the backfill the whole catalog
     * with `channelIcp == null`, the verifier an email list, the bounce feed a set
     * of addresses. Discover, import and harvest do not: they created the row and
     * are its only owner, so a deferred check would answer the wrong question.
     */
    fromSharedPool?: boolean;
  } = {},
): Promise<boolean> {
  const creator = await prisma.creator.findUnique({
    where: { id: creatorId },
    select: {
      id: true,
      createdAt: true,
      officialWebsiteUrl: true,
      instagramUrl: true,
      twitterUrl: true,
      tiktokUrl: true,
      emails: {
        where: { verificationStatus: { notIn: [...UNUSABLE_EMAIL] } },
        select: { id: true },
        take: 1,
      },
      /* A match is a decision about a real request. This cleanup exists for rows
         that were only ever a search hit, so a linked creator is out of scope —
         even without contact yet, its emails are attached later in the run. */
      icpChannels: { select: { brandIcpId: true }, take: 1 },
    },
  });
  if (!creator) return false;
  if (creator.icpChannels.length > 0) return false;
  if (options.fromSharedPool) {
    if (Date.now() - creator.createdAt.getTime() < HELD_BY_RUN_MS) return false;
    /* An old row a match is deciding on right now: it has no link yet, so the
       check above cannot see that the run is about to write one. */
    if (await matchRunInFlight()) return false;
  }
  /* A site is a way to a contact, not a contact: `hasContactPath` is the keep
     rule, `hasPublicContact` stays the "can we write to them" rule. A channel
     whose only entry point is its website is kept — the crawl has somewhere to
     look, and the profile, the domain verdict and the embedding hang from this
     row. Deleting it also kept the backfill queue permanently empty, since that
     queue is `NOT: USABLE_CONTACT`.
     The profile is deliberately absent from this test: an unwritten `channelIcp`
     is work the backfill still owns, not a reason to delete a reachable row. */
  if (hasContactPath({
    officialWebsiteUrl: creator.officialWebsiteUrl,
    instagramUrl: creator.instagramUrl,
    twitterUrl: creator.twitterUrl,
    tiktokUrl: creator.tiktokUrl,
    emailCount: creator.emails.length,
  })) return false;

  await prisma.jobItem.updateMany({ where: { creatorId }, data: { creatorId: null } });
  /* `deleteMany` so a row removed by a concurrent job between the read above and
     this write is a no-op, not a P2025 that aborts the caller. */
  await prisma.creator.deleteMany({ where: { id: creatorId } });
  return true;
}

/**
 * Puts a creator back in the contact crawl after its last address died.
 *
 * `applyEmailOutcome` records `emailSearchStatus: "FOUND"` from *any* stored
 * email row, and `discoverPublicEmail` returns early unless the status is
 * `NOT_SEARCHED`. So a bounce leaves the status `FOUND` while every address is
 * `INVALID`: the creator has nowhere to write and is never crawled again, even
 * though its site may publish a different mailbox. The status is the only thing
 * standing between it and a retry, so it is reopened here.
 *
 * Only a filled website qualifies. Without one the crawl has no entry point and
 * the retry would be a request that answers nothing.
 */
export async function reopenContactSearch(creatorId: string): Promise<boolean> {
  const creator = await prisma.creator.findUnique({
    where: { id: creatorId },
    select: { officialWebsiteUrl: true },
  });
  if (!filled(creator?.officialWebsiteUrl)) return false;
  const reopened = await prisma.creator.updateMany({
    where: { id: creatorId, emailSearchStatus: { in: ["FOUND", "NOT_FOUND", "NEEDS_REVIEW"] } },
    data: { emailSearchStatus: "NOT_SEARCHED" },
  });
  if (reopened.count > 0) {
    logger.info("contact search reopened", { creatorId, website: creator?.officialWebsiteUrl });
  }
  return reopened.count > 0;
}
