import { ICP_MAX_SUBSCRIBERS, ICP_MIN_SUBSCRIBERS } from "@/lib/icp/audience";
import { ACTIVE_WINDOW_LABEL } from "@/lib/youtube/qualify";

/**
 * Why one channel did or did not become a match.
 *
 * The job page showed matched/inspected/errors and nothing else, so a run that
 * kept 3 of 140 could not be read: a band rejection, a silent language read and
 * a domain disagreement all looked like the same 137. These are the reasons the
 * funnel already counts internally, written per channel.
 */
export type MatchEvidenceKind =
  | "matched"
  | "in_band"
  | "unread"
  | "inactive"
  | "language"
  | "country"
  | "hidden_subscribers"
  | "below_minimum"
  | "above_maximum"
  | "missing_country"
  | "outside_region"
  | "already_proposed"
  | "not_classified"
  | "not_domain_match";

export type MatchEvidence = {
  name: string;
  kind: MatchEvidenceKind;
};

export type MatchEvidenceView = {
  outcome: string;
  reason: string;
  tone: "green" | "amber" | "muted";
};

/** The band the search keeps, spelled out because "too small" alone says nothing. */
export const MATCH_EVIDENCE_BAND = `${ICP_MIN_SUBSCRIBERS}–${ICP_MAX_SUBSCRIBERS} subscribers`;

/** The one line the job page shows for a channel, in the words of the funnel. */
export function matchEvidenceView(kind: MatchEvidenceKind): MatchEvidenceView {
  switch (kind) {
    case "matched":
      return { outcome: "Matched", reason: "Both domain passes named this channel's own domain.", tone: "green" };
    case "in_band":
      return { outcome: "In band", reason: "Inside the subscriber band; waiting for the domain decision.", tone: "muted" };
    case "unread":
      return { outcome: "Could not read", reason: "The channel read did not finish, so activity and language are unknown.", tone: "amber" };
    case "inactive":
      return { outcome: "Inactive", reason: `No public upload in the last ${ACTIVE_WINDOW_LABEL}.`, tone: "amber" };
    case "language":
      return { outcome: "Other language", reason: "The channel's texts did not read as the requested language.", tone: "amber" };
    case "country":
      return { outcome: "Other country", reason: "The channel's texts place it outside the requested countries.", tone: "amber" };
    case "hidden_subscribers":
      return { outcome: "Hidden count", reason: "YouTube does not publish this channel's subscriber count.", tone: "amber" };
    case "below_minimum":
      return { outcome: "Too small", reason: `Under ${ICP_MIN_SUBSCRIBERS} subscribers.`, tone: "amber" };
    case "above_maximum":
      return { outcome: "Too large", reason: `Over ${ICP_MAX_SUBSCRIBERS} subscribers.`, tone: "amber" };
    case "missing_country":
      return { outcome: "No country", reason: "No readable country on the channel, and countries were requested.", tone: "amber" };
    case "outside_region":
      return { outcome: "Other country", reason: "The declared channel country is not one of the requested ones.", tone: "amber" };
    case "already_proposed":
      return { outcome: "Already proposed", reason: "This channel is already on another request of the same site.", tone: "muted" };
    case "not_classified":
      return {
        outcome: "Not read",
        reason: "The run reached its model-reading cap before this channel, so no domain verdict was ever asked for it.",
        tone: "muted",
      };
    case "not_domain_match":
      return {
        outcome: "Off domain",
        reason: "The domain gate did not accept this channel: both independent passes must name the same matching path at 0.85 or better.",
        tone: "amber",
      };
    default:
      return { outcome: "Inspected", reason: `Checked against ${MATCH_EVIDENCE_BAND}.`, tone: "muted" };
  }
}
