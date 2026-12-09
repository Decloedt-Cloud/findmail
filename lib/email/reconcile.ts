import { isSameSite } from "@/lib/email/normalize";
import { isFreeMailHost } from "@/lib/email/website";

/**
 * What a stored contact's confidence should be, given where its channel's site
 * really is.
 *
 * Written after a backfill damaged real data twice, both times by deciding from
 * the wrong input:
 *
 *  1. It reconciled from the contacts a **fresh crawl re-found**. A crawl that
 *     did not reproduce the address left the row untouched while the log said
 *     "already matches". Six legitimate contacts stayed demoted. The stored row
 *     plus the resolved site is enough to decide; re-finding the address on the
 *     page adds nothing.
 *  2. It wrote whatever the crawl concluded, including a demotion. A short link
 *     that failed to resolve produced `LOW`, which overwrote a correct `HIGH`.
 *     Absence of evidence is not a verdict.
 *
 * So this function only ever returns a **promotion** or `null`. Demotion has
 * exactly one deterministic cause — an address claiming a mail provider as its
 * own domain — and that is handled separately, without any crawl, because it
 * needs no evidence to be sure.
 */
export type ContactVerdict = { confidenceStatus: "HIGH"; isOnOfficialDomain: true } | null;

/** The host part of an address — what `isFreeMailHost` must be given. */
function domainOf(email: string): string {
  const at = email.lastIndexOf("@");
  return at === -1 ? "" : email.slice(at + 1).trim().toLowerCase();
}

export function verdictFromResolvedSite(input: {
  normalizedEmail: string;
  /** Where the channel's site actually served. `null` when it was never reached. */
  resolvedWebsiteUrl: string | null;
  /** The site is a page about the channel on a host that is not theirs. */
  thirdPartyPage: boolean;
}): ContactVerdict {
  /* Never reached: no evidence, no change. */
  if (!input.resolvedWebsiteUrl) return null;
  /* A venue's page is not proof that the address is the channel's. */
  if (input.thirdPartyPage) return null;
  /* `gmail.com` is where an address lives, never a site the address is "on". */
  if (isFreeMailHost(domainOf(input.normalizedEmail))) return null;
  /* The address sits on the host of the channel's own site: that is the claim
     `isOnOfficialDomain` makes, and it is true. */
  if (!isSameSite(input.normalizedEmail, input.resolvedWebsiteUrl)) return null;
  return { confidenceStatus: "HIGH", isOnOfficialDomain: true };
}

/**
 * The one demotion this codebase can make without a crawl: an address on a mail
 * provider cannot be "on the official domain", because that would make the mail
 * provider the channel's website. True whatever the crawl said.
 */
export function claimsFreeMailAsOwnDomain(input: {
  normalizedEmail: string;
  isOnOfficialDomain: boolean;
}): boolean {
  return input.isOnOfficialDomain && isFreeMailHost(domainOf(input.normalizedEmail));
}
