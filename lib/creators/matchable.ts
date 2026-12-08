/**
 * Why a saved creator cannot be proposed by the ICP catalog.
 *
 * `MATCHABLE_FOR_ICP` (`lib/creators/contact.ts`) is the single bar: visible,
 * public audience inside the ICP band, a channel ICP, and a usable contact. The
 * dashboard's "Not matchable for ICP" card is `total − matchable`, so a number
 * there is only actionable once it is split into the check that failed. This
 * module does that split, from values the caller already has, so the repair
 * script and its tests never need Postgres.
 *
 * Pure: the caller passes booleans and numbers, nothing is read here.
 */

import { ICP_MAX_SUBSCRIBERS, ICP_MIN_SUBSCRIBERS } from "@/lib/icp/audience";

/**
 * One failed check. A creator can fail several at once; the repair script fixes
 * `subscribers-unknown` (a re-read can settle it) and leaves the others, which
 * no local data can invent.
 */
export type UnmatchableReason =
  /** A social URL is the only contact, and it is missing or blank. */
  | "no-contact"
  /** `channelIcp` was never written (a channel stored before the ICP pass). */
  | "no-icp"
  /** Subscribers hidden, or never read: no way to test the band. */
  | "subscribers-unknown"
  /** Public and countable, but below the ICP floor. */
  | "subscribers-too-few"
  /** Public and countable, but above the ICP ceiling. */
  | "subscribers-too-many";

/** Human labels for the script's breakdown. Kept out of the classifier. */
export const REASON_LABEL: Record<UnmatchableReason, string> = {
  "no-contact": "no usable contact (email / Instagram / X / TikTok)",
  "no-icp": "no channel ICP stored",
  "subscribers-unknown": "subscriber count hidden or never read",
  "subscribers-too-few": `under ${ICP_MIN_SUBSCRIBERS} subscribers`,
  "subscribers-too-many": `over ${ICP_MAX_SUBSCRIBERS} subscribers`,
};

export type MatchableInput = {
  /** A channel ICP is stored (`channelIcp` is neither SQL NULL nor JSON null). */
  hasChannelIcp: boolean;
  /** At least one non-empty social URL, or a usable email. */
  hasUsableContact: boolean;
  /** `PUBLIC` when the platform publishes a count. */
  subscriberVisibility: string;
  subscriberCount: number | null;
};

/**
 * Every check the creator fails, in the order a person should read them: the
 * ones they can fix first, the ones that are a property of the channel last.
 * Empty means the creator is matchable.
 */
export function unmatchableReasons(input: MatchableInput): UnmatchableReason[] {
  const reasons: UnmatchableReason[] = [];
  if (!input.hasUsableContact) reasons.push("no-contact");
  if (!input.hasChannelIcp) reasons.push("no-icp");
  if (input.subscriberVisibility !== "PUBLIC" || input.subscriberCount == null) {
    /* No count means the band cannot be tested at all, which is a different
       problem from a count outside it: one is missing data, the other a fact. */
    reasons.push("subscribers-unknown");
  } else if (input.subscriberCount < ICP_MIN_SUBSCRIBERS) {
    reasons.push("subscribers-too-few");
  } else if (input.subscriberCount > ICP_MAX_SUBSCRIBERS) {
    reasons.push("subscribers-too-many");
  }
  return reasons;
}

/** True when the only thing between this creator and the catalog is a re-read. */
export function repairableByReread(reasons: UnmatchableReason[]): boolean {
  return reasons.length > 0 && reasons.every((reason) => reason === "subscribers-unknown");
}
