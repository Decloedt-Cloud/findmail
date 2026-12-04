import { fetchPublicPage, fetchPublicText } from "@/lib/email/crawl";
import { EmailDiscoveryService, type EmailCandidate } from "@/lib/email/discovery";
import { assessEmail } from "@/lib/email/normalize";
import { hunterProviderFromEnv } from "@/lib/email/providers";

/**
 * The public contact crawl, built once.
 *
 * Email Finder, Discover, the CSV import and the ICP CSV build all ask the same
 * question — "is this channel reachable?" — against the same public pages. They
 * share this construction so a change to the crawl (page budget, licensed
 * provider) reaches every one of them at once.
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

/** What a crawl left behind, flattened to what a CSV column can carry. */
export type ProbedContact = {
  websiteUrl: string | null;
  email: string | null;
  instagram: string | null;
  twitter: string | null;
  tiktok: string | null;
};

export const EMPTY_CONTACT: ProbedContact = {
  websiteUrl: null,
  email: null,
  instagram: null,
  twitter: null,
  tiktok: null,
};

/**
 * The one address worth keeping: the import stores a row's email only when it
 * passes syntax and placeholder checks, so the build must apply that same bar
 * before it calls a channel reachable.
 */
export function usableEmailOf(emails: EmailCandidate[]): string | null {
  for (const email of emails) {
    const assessment = assessEmail(email.normalizedEmail);
    if (assessment.validSyntax && !assessment.placeholder) return assessment.normalized;
  }
  return null;
}

/** Same bar as `hasPublicContact`: an email, or a social profile the crawl found. */
export function hasUsableContact(contact: ProbedContact | null | undefined): boolean {
  if (!contact) return false;
  return Boolean(contact.email || contact.instagram || contact.twitter || contact.tiktok);
}

/**
 * Crawl one channel and flatten the outcome. A channel with no description and
 * no site still gets a chance: `discover` reads the channel URL's own pages.
 */
export async function probeContact(input: {
  description: string | null;
  channelUrl: string;
  existingWebsite?: string | null;
}): Promise<ProbedContact> {
  const outcome = await contactDiscoveryService().discover({
    description: input.description,
    channelUrl: input.channelUrl,
    existingWebsite: input.existingWebsite ?? null,
  });
  return {
    websiteUrl: outcome.website.officialWebsiteUrl ?? null,
    email: usableEmailOf(outcome.emails),
    instagram: outcome.socials.instagram ?? null,
    twitter: outcome.socials.twitter ?? null,
    tiktok: outcome.socials.tiktok ?? null,
  };
}
