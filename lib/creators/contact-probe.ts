import { fetchPublicPage, fetchPublicText } from "@/lib/email/crawl";
import {
  EmailDiscoveryService,
  type EmailCandidate,
  type EmailDiscoveryOutcome,
} from "@/lib/email/discovery";
import { assessEmail } from "@/lib/email/normalize";
import { hunterProviderFromEnv } from "@/lib/email/providers";

/**
 * The public contact crawl, built once.
 *
 * Discover, the ICP harvest and the Email Finder all ask the same question —
 * "is this channel reachable?" — against the same public pages. They share this
 * construction so a change to the crawl (page budget, licensed provider)
 * reaches every one of them at once.
 */
export function contactDiscoveryService() {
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
 * The one address worth keeping: a channel is stored with an email only when it
 * passes syntax and placeholder checks, so this is the same bar the store holds.
 *
 * An address that belongs to the page it was read on is not a way to reach the
 * creator, so it does not make a channel reachable — and therefore does not make
 * the harvest keep it as a contact. It is still stored when the channel has
 * another reason to be kept, marked `isThirdParty`, for a reviewer.
 */
export function usableEmailOf(emails: EmailCandidate[]): string | null {
  for (const email of emails) {
    if (email.isThirdParty) continue;
    const assessment = assessEmail(email.normalizedEmail);
    if (assessment.validSyntax && !assessment.placeholder) return assessment.normalized;
  }
  return null;
}

/** Only the addresses the store will accept — placeholders never reach the database. */
export function storableEmails(emails: EmailCandidate[]): EmailCandidate[] {
  return emails.filter((email) => {
    const assessment = assessEmail(email.normalizedEmail);
    return assessment.validSyntax && !assessment.placeholder;
  });
}

/** An email, or a social profile the crawl found: what makes a channel reachable. */
export function hasUsableContact(
  outcome: Pick<EmailDiscoveryOutcome, "emails" | "socials"> | null | undefined,
): boolean {
  if (!outcome) return false;
  if (usableEmailOf(outcome.emails)) return true;
  return Boolean(outcome.socials.instagram || outcome.socials.twitter || outcome.socials.tiktok);
}

/**
 * Crawl one channel and hand back everything the crawl found.
 *
 * The crawl follows what the description publishes: its official website and any
 * link hub (`linktr.ee` and friends). A channel whose description carries no link
 * has no page to read — the description is then the only evidence, and a creator
 * who writes a sentence without a URL is unreachable by this path whatever the
 * crawler does. `notes` says which step stopped.
 */
export async function probeContact(input: {
  description: string | null;
  channelUrl: string;
  existingWebsite?: string | null;
  /** About-panel links: published by the creator, absent from the description. */
  links?: string[];
  /** The channel's own name, to judge whether the chosen site is really theirs. */
  channelName?: string | null;
}): Promise<EmailDiscoveryOutcome> {
  return contactDiscoveryService().discover({
    description: input.description,
    channelUrl: input.channelUrl,
    existingWebsite: input.existingWebsite ?? null,
    links: input.links ?? [],
    channelName: input.channelName ?? null,
  });
}
