import type { ConfidenceStatus, EmailContact } from "@prisma/client";

const STATUS_RANK: Record<string, number> = {
  VERIFIED: 0,
  SYNTAX_VALID: 1,
  DISCOVERED: 2,
  UNKNOWN: 3,
  NEEDS_REVIEW: 4,
  INVALID: 5,
  NOT_FOUND: 6,
};

const CONFIDENCE_RANK: Record<ConfidenceStatus, number> = {
  HIGH: 3,
  MEDIUM: 2,
  LOW: 1,
  AMBIGUOUS: 0,
};

type RankedEmail = Pick<EmailContact, "verificationStatus" | "confidenceStatus"> & {
  isGenericInbox?: boolean;
  isThirdParty?: boolean;
  emailAddress?: string | null;
  verificationProvider?: string | null;
};

const UNUSABLE_EMAIL = new Set(["INVALID", "NOT_FOUND"]);

/**
 * An address that belongs to the page it was read on rather than to the
 * creator. Displayed, never counted: a support inbox on a payment page or a
 * venue's box office is not a way to reach the channel.
 *
 * Optional so a select that was written before this column existed still type
 * checks; an absent value is "not a third party", matching the SQL default.
 */
function thirdPartyAddress(email: { isThirdParty?: boolean | null }) {
  return email.isThirdParty === true;
}

/** Gmail reported that this mailbox does not exist. */
export function gmailRejectedAddress(email: { verificationStatus?: string | null; verificationProvider?: string | null }) {
  return email.verificationStatus === "INVALID" && email.verificationProvider === "gmail-bounce";
}

function compareEmails(left: RankedEmail, right: RankedEmail) {
  const generic = Number(Boolean(left.isGenericInbox)) - Number(Boolean(right.isGenericInbox));
  if (generic !== 0) return generic;
  const status = (STATUS_RANK[left.verificationStatus] ?? 9) - (STATUS_RANK[right.verificationStatus] ?? 9);
  if (status !== 0) return status;
  return CONFIDENCE_RANK[right.confidenceStatus] - CONFIDENCE_RANK[left.confidenceStatus];
}

export function pickPrimaryEmail<T extends RankedEmail>(emails: T[]) {
  return usablePublicEmails(emails)[0] ?? null;
}

/** Addresses a provider confirmed. Wayo invites only these. */
export function verifiedPublicEmails<T extends RankedEmail>(emails: T[]) {
  return usablePublicEmails(emails).filter((email) => email.verificationStatus === "VERIFIED");
}

export function pickVerifiedEmail<T extends RankedEmail>(emails: T[]) {
  return verifiedPublicEmails(emails)[0] ?? null;
}

/** Addresses the match can propose. A mailbox stays until Gmail says it does not exist. */
export function matchableEmails<T extends RankedEmail>(emails: T[]) {
  return emails
    .filter((email) => {
      if (gmailRejectedAddress(email)) return false;
      if (thirdPartyAddress(email)) return false;
      if (typeof email.emailAddress === "string" && !email.emailAddress.trim()) return false;
      return true;
    })
    .sort(compareEmails);
}

/** Every address worth showing. Needs review stays when nothing verified exists. Invalid or blank addresses are dropped. */
export function usablePublicEmails<T extends RankedEmail>(emails: T[]) {
  return emails
    .filter((email) => {
      if (UNUSABLE_EMAIL.has(email.verificationStatus)) return false;
      if (thirdPartyAddress(email)) return false;
      if (typeof email.emailAddress === "string" && !email.emailAddress.trim()) return false;
      return true;
    })
    .sort(compareEmails);
}

export function channelOriginLabel(source: string) {
  if (source === "YOUTUBE_SEARCH") return "YouTube search";
  if (source === "CSV_IMPORT") return "CSV import";
  if (source === "MANUAL") return "Added manually";
  return source.replaceAll("_", " ");
}

export function emailOriginLabel(source: string) {
  if (source === "CHANNEL_DESCRIPTION") return "Channel description";
  if (source === "MAILTO") return "Mailto link";
  if (source === "PUBLIC_PAGE") return "Public page";
  if (source === "CSV_IMPORT") return "CSV import";
  if (source === "LICENSED_PROVIDER") return "Contact provider";
  if (source === "MANUAL") return "Added manually";
  return source.replaceAll("_", " ");
}

export function provenanceNote(sourceType: string) {
  switch (sourceType) {
    case "CHANNEL_DESCRIPTION":
      return "Published in the channel description returned as public metadata. This is not YouTube's private contact-email field.";
    case "MAILTO":
      return "Extracted from a public mailto link.";
    case "PUBLIC_PAGE":
      return "Extracted from a public page on a website or link hub published by the creator.";
    case "LICENSED_PROVIDER":
      return "Returned by the configured licensed contact provider. Not marked verified.";
    case "CSV_IMPORT":
      return "Imported from a CSV file. Syntax was checked. The address was not verified automatically.";
    default:
      return "Stored from a user-entered source. Not verified automatically.";
  }
}
