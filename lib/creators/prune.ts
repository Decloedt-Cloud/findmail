/**
 * Which creator rows a manual prune may remove.
 *
 * `discardCreatorIfUnreachable` keeps a row whose only entry point is its
 * website, because the contact crawl can still read an address there. That rule
 * is right while the crawl still owes an answer, and wrong once it has answered:
 * a channel whose site was read and produced nothing is a row that will never be
 * proposable (`USABLE_CONTACT` excludes it by design), so it only inflates
 * storage and the dashboard's "not matchable" count.
 *
 * This module is the other half of that decision — the bounded side. It never
 * runs in the worker: only `scripts/prune-unreachable-creators.ts` applies it,
 * manually, and only to rows the crawl has already finished with.
 *
 * Pure: no prisma client, no clock of its own. The script passes the values in.
 */

import { hasPublicContact } from "@/lib/creators/contact";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Days a site-backed row may sit with no address after the crawl came back
 * empty, before a manual prune can remove it.
 *
 * The grace exists because a crawl is not final: a mailbox appears, a robots
 * rule loosens, an operator re-runs the backfill. Two weeks is long enough that
 * a row is not racing a retry, short enough that a dead channel does not sit in
 * the catalog for a year.
 */
export const SITE_ONLY_PRUNE_DAYS = (() => {
  const parsed = Number(process.env.SITE_ONLY_PRUNE_DAYS);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 14;
})();

export type PruneRow = {
  officialWebsiteUrl?: string | null;
  instagramUrl?: string | null;
  twitterUrl?: string | null;
  tiktokUrl?: string | null;
  /** Count of emails that are not INVALID / NOT_FOUND. */
  emailCount?: number;
  emailSearchStatus?: string | null;
  /** When the channel entered the catalog; the age the grace is measured from. */
  discoveredAt?: Date | null;
};

/** Why the row may go, or null when it must stay. The reason is for the log. */
export type PruneReason = "no-contact-path" | "site-crawl-exhausted";

export function pruneReason(
  row: PruneRow,
  now: Date = new Date(),
  graceDays: number = SITE_ONLY_PRUNE_DAYS,
): PruneReason | null {
  /* A usable address or a social profile is proposable (`USABLE_CONTACT`), so the
     row is not dead whatever the crawl wrote in the status. */
  if (hasPublicContact(row)) return null;

  /* Nothing but a site, or nothing at all. */
  const site = row.officialWebsiteUrl?.trim();
  if (!site) return "no-contact-path";

  /* The crawl has not answered for this site yet — it never ran, or the status
     still says an address was found. Both are pending work, not a dead end. */
  if (row.emailSearchStatus !== "NOT_FOUND") return null;

  const since = row.discoveredAt?.getTime();
  /* No age means no evidence the crawl finished long ago. Keeping is the safe
     side: this function's job is to remove what is provably dead. */
  if (since == null || !Number.isFinite(since)) return null;
  if (now.getTime() - since < Math.max(0, graceDays) * DAY_MS) return null;
  return "site-crawl-exhausted";
}
