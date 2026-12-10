import { extractEmailsFromHtml, extractEmailsFromText, pageTitle } from "@/lib/email/extract";
import { isSameSite } from "@/lib/email/normalize";
import { statusAfterSyntaxCheck, type EmailVerificationStatus } from "@/lib/email/status";
import { candidateContactUrls, chooseOfficialWebsite, classifyUrl, domainFromWebsite, extractUrls, isPlatformHost, isShortenerHost } from "@/lib/email/website";
import { isThirdPartyPage, pathNamesCreator } from "@/lib/email/ownership";
import { mergeSocialProfiles, socialProfilesFromText, type SocialProfiles } from "@/lib/youtube/contacts";
import { pathAllowedByRobots, parseRobots, type RobotRules } from "@/lib/robots";

export type PageFetchResult =
  | { ok: true; url: string; status: number; body: string; chain?: string[] }
  | { ok: false; url: string; error: string };

export type LicensedContact = { email: string; sourceUrl?: string | null };

export type EmailCandidate = {
  emailAddress: string;
  normalizedEmail: string;
  sourceUrl: string | null;
  sourceType: "PUBLIC_PAGE" | "MAILTO" | "CHANNEL_DESCRIPTION" | "LICENSED_PROVIDER";
  extractionMethod: "MAILTO_LINK" | "VISIBLE_TEXT" | "CHANNEL_DESCRIPTION" | "PROVIDER_API";
  confidenceStatus: "HIGH" | "MEDIUM" | "LOW" | "AMBIGUOUS";
  verificationStatus: EmailVerificationStatus;
  isOnOfficialDomain: boolean;
  /**
   * The address belongs to the page it was read on, not to the creator: a
   * payment page's support inbox, a venue's box office, a shop's help desk.
   *
   * Kept as a stored row for a reviewer, but never counted as a way to reach
   * the channel — `USABLE_CONTACT` refuses it, so a creator whose only address
   * is somebody else's is not proposed to an advertiser.
   */
  isThirdParty: boolean;
  isGenericInbox: boolean;
  pageTitle: string | null;
};

export type WebsiteDiscovery = {
  officialWebsiteUrl: string | null;
  websiteStatus: "FOUND" | "UNAVAILABLE";
  websiteEvidence: string;
  hubs: string[];
  /**
   * Whether the stored URL is the creator's own site and safe to crawl.
   * `false` for a platform page (marketplace, streaming, payment): the URL is
   * kept as a reachable presence, but the page cannot carry the creator's
   * address and its host belongs to the platform.
   */
  crawlable: boolean;
  /**
   * The URL the chosen site actually served, when it is not the stored one — a
   * shortener redirects away from itself.
   *
   * `null` means the crawl never reached it. That is **not** evidence that a
   * contact is off-domain: a robots wall, a timeout, or a page over the size
   * limit all leave us ignorant. A caller that rewrites stored confidence must
   * wait for a resolution instead of reading `null` as a verdict.
   */
  resolvedWebsiteUrl: string | null;
  /**
   * The redirects that led there, when the site was reached. Empty otherwise.
   *
   * Kept so a surprising destination can be attributed: the last entry is the
   * page that answered, the first is the link the channel published. A run that
   * reported eight unrelated short links landing on one page could not tell
   * whether that page was their real destination or an interception.
   */
  resolvedChain: string[];
  /**
   * The page the crawl read belongs to somebody else. Two ways that happens: a
   * shortener lands on a platform (a payment page, a shared document, a shop),
   * or the chosen site is an inner page *about* the channel on another host (a
   * venue's event page, an affiliate article). Either way the addresses found
   * there belong to that host, so they are never promoted, whatever their
   * domain says.
   */
  thirdPartyPage: boolean;
};

/** Everything one public crawl of a channel leaves behind. */
export type EmailDiscoveryOutcome = {
  website: WebsiteDiscovery;
  emails: EmailCandidate[];
  socials: SocialProfiles;
  notes: string[];
};

/**
 * Everything the channel published about itself, as one block of text.
 *
 * The description and the About links are read by the same extractors, and a
 * link is only useful if it looks like the rest of the description. Joining them
 * means `extractUrls`, `chooseOfficialWebsite` and `socialProfilesFromText` see
 * one document instead of two — no second code path, no second set of rules.
 */
export function metadataText(description: string | null | undefined, links?: readonly string[]): string {
  const parts = [description ?? "", ...(links ?? [])]
    .map((part) => (part ?? "").trim())
    .filter(Boolean);
  return parts.join("\n");
}

export class EmailDiscoveryService {
  constructor(
    private readonly options: {
      maxPages: number;
      fetchPage: (url: string) => Promise<PageFetchResult>;
      fetchText: (url: string) => Promise<PageFetchResult>;
      licensedLookup?: (domain: string) => Promise<LicensedContact[]>;
    },
  ) {}

  websiteFromMetadata(description: string, existingWebsite?: string | null): WebsiteDiscovery {
    const links = extractUrls(`${description}\n${existingWebsite ?? ""}`);
    const chosen = chooseOfficialWebsite(links);
    return {
      officialWebsiteUrl: chosen.website,
      websiteStatus: chosen.website ? "FOUND" : "UNAVAILABLE",
      websiteEvidence: chosen.evidence,
      hubs: chosen.hubs,
      crawlable: chosen.crawlable,
      /* Filled in by `discover` once the crawl reports where it landed. */
      resolvedWebsiteUrl: null,
      resolvedChain: [],
      thirdPartyPage: false,
    };
  }

  /**
   * The channel's public metadata for one crawl.
   *
   * `links` are the About panel's Links — URLs the creator published but did not
   * write in the description paragraph. They are read as part of the same text:
   * a channel whose description is one sentence of prose and whose Links carry
   * the site is otherwise "no description" to every reader below.
   */
  async discover(input: {
    description: string | null;
    channelUrl: string;
    existingWebsite?: string | null;
    links?: string[];
    /** Read only to judge whether the chosen site is really the creator's. */
    channelName?: string | null;
    /**
     * Crawl this URL instead of the site the metadata points at.
     *
     * A caller that already *stored* a URL is asking a question about that URL
     * — "where does this shortener land?" — not about whichever link the
     * description happens to name today. Without this, a description naming a
     * different site sends the crawl there and the answer is about the wrong
     * page: the reconciliation script read eight channels' descriptions, landed
     * on the same unrelated site, and would have judged their contacts against
     * it. The metadata is still read for addresses; only the site is forced.
     */
    forceWebsite?: string | null;
  }): Promise<EmailDiscoveryOutcome> {
    const notes: string[] = [];
    const metadata = metadataText(input.description, input.links);
    const website = this.websiteFromMetadata(metadata, input.existingWebsite);
    if (input.forceWebsite) {
      website.officialWebsiteUrl = input.forceWebsite;
      website.websiteStatus = "FOUND";
      website.websiteEvidence = "forced by caller";
      website.crawlable = true;
      website.resolvedWebsiteUrl = null;
      website.resolvedChain = [];
    }
    const emails: EmailCandidate[] = [];
    let socials = socialProfilesFromText(metadata);

    for (const found of extractEmailsFromText(metadata)) {
      emails.push(
        this.toCandidate(found.original, found.method === "MAILTO_LINK" ? "MAILTO" : "CHANNEL_DESCRIPTION", "CHANNEL_DESCRIPTION", input.channelUrl, null, website.officialWebsiteUrl, found.genericInbox, false),
      );
    }

    /* A platform page is kept as a presence but never scanned or sent to the
       licensed provider: it is not the creator's site. */
    const pagesToScan = [...website.hubs];
    if (website.crawlable && website.officialWebsiteUrl) pagesToScan.push(website.officialWebsiteUrl);

    /* A shortener is a pointer: what the channel published, not where its site
       lives. Everything below judges and compares against the site, so the
       pointer is replaced as soon as the crawl reveals the destination. Until
       then it is the only reference we have. */
    const storedSite = website.officialWebsiteUrl;
    const shortener = storedSite ? isShortenerHost(storedSite) : false;
    let effectiveSite: string | null = storedSite;

    /* Robots rules for the chosen site, kept so the ownership check below can
       read the root without fetching robots.txt twice. `landed` is the URL the
       chosen site actually served: a shortener redirects away from itself. */
    let siteRules: RobotRules | null = null;
    let landed: string | null = null;

    for (const startUrl of pagesToScan) {
      const { pages, rules, chain } = await this.scanSite(startUrl, notes);
      if (startUrl === website.officialWebsiteUrl) {
        siteRules = rules;
        landed = pages[0]?.url ?? null;
        /* Recorded even when it equals the stored URL: a caller must be able to
           tell "reached, address is right" from "never reached". */
        website.resolvedWebsiteUrl = landed;
        website.resolvedChain = chain;
        if (shortener && landed) effectiveSite = landed;
      }
      for (const page of pages) {
        const title = pageTitle(page.body);
        socials = mergeSocialProfiles(socials, socialProfilesFromText(page.body));
        for (const found of extractEmailsFromHtml(page.body)) {
          emails.push(
            this.toCandidate(
              found.original,
              found.method === "MAILTO_LINK" ? "MAILTO" : "PUBLIC_PAGE",
              found.method,
              page.url,
              title,
              /* The stored URL may be a shortener; the address belongs to the
                 site it landed on, not to the pointer. */
              effectiveSite,
              found.genericInbox,
              found.method === "MAILTO_LINK",
            ),
          );
        }
      }
    }

    /* A pointer can land on somebody else's product: a payment page, a shared
       document, a marketplace shop, a social profile. That host is theirs, so
       its addresses are theirs and it must never be offered to a licensed
       provider — a measured run asked about `paypal.com` and `docs.google.com`
       on behalf of two creators, and any address on those pages would have been
       stored as the creator's own. */
    const landedOnForeignHost = landed !== null && classifyUrl(landed) !== "website";
    if (landedOnForeignHost) {
      notes.push("The link lands on a platform or a document, not on the creator's own site");
    }

    /* Is the chosen site a page about the creator on someone else's host?
       Asked only when the URL is an inner page that already names them — a root
       or an ordinary subpage costs no extra request. Deciding needs the host's
       own brand, which lives at its root; `scanSite` fetches the chosen URL, not
       the root, so this is the one request the judgement costs. */
    const aboutCreator =
      !landedOnForeignHost && website.crawlable && effectiveSite
        ? pathNamesCreator({ channelName: input.channelName, websiteUrl: effectiveSite })
        : false;
    let rootTitle: string | null = null;
    if (aboutCreator && siteRules && effectiveSite) {
      let rootOrigin: string | null = null;
      try {
        rootOrigin = new URL(effectiveSite).origin;
      } catch {
        rootOrigin = null;
      }
      if (rootOrigin && pathAllowedByRobots("/", siteRules)) {
        const root = await this.options.fetchPage(rootOrigin);
        if (root.ok && root.status < 400) rootTitle = pageTitle(root.body);
      }
    }

    const thirdPartyPage =
      landedOnForeignHost ||
      (aboutCreator && effectiveSite
        ? isThirdPartyPage({
            channelName: input.channelName,
            websiteUrl: effectiveSite,
            rootTitle,
          })
        : false);
    if (thirdPartyPage && !landedOnForeignHost) {
      notes.push("Chosen site is a page about the channel on someone else's host; its addresses were downgraded");
    }
    website.thirdPartyPage = thirdPartyPage;

    /* Never ask the licensed provider about a pointer: `bit.ly` is not a company
       whose employees we are looking for. A shortener that never landed has no
       domain to ask about at all, and a page that belongs to somebody else has
       that somebody's domain in it. */
    if (
      website.crawlable &&
      effectiveSite &&
      !(shortener && !landed) &&
      !thirdPartyPage &&
      this.options.licensedLookup
    ) {
      try {
        const domain = domainFromWebsite(effectiveSite);
        const licensed = await this.options.licensedLookup(domain);
        for (const contact of licensed) {
          emails.push(
            this.toCandidate(contact.email, "LICENSED_PROVIDER", "PROVIDER_API", contact.sourceUrl ?? null, null, effectiveSite, false, false),
          );
        }
      } catch (error) {
        notes.push(error instanceof Error ? error.message : "Licensed contact provider failed");
      }
    }

    const deduped = this.dedupe(emails);
    const ambiguous = new Set(deduped.map((email) => email.normalizedEmail.split("@")[1])).size > 1;
    return {
      website,
      socials,
      notes,
      emails: deduped.map((email) => {
        /* An address on a host that belongs to somebody else is that somebody's
           address. Downgraded, never dropped: the row keeps the contact and a
           reviewer can still see it. */
        const foreignHost = thirdPartyPage && email.isOnOfficialDomain;
        /* Where the address itself decides: a support inbox on a marketplace or
           a payment page is the platform's, whoever crawled it. Where the page
           decides: a crawl that read somebody else's page cannot vouch for any
           mailbox on it, even one on the creator's own domain — which is what
           `NEEDS_REVIEW` already said, and what kept such a row proposable. */
        const isThirdParty = isPlatformHost(domainOfEmail(email.normalizedEmail)) || foreignHost;
        return {
          ...email,
          isOnOfficialDomain: foreignHost ? false : email.isOnOfficialDomain,
          isThirdParty,
          verificationStatus: statusAfterSyntaxCheck(true, foreignHost || (ambiguous && !email.isOnOfficialDomain)),
          confidenceStatus: foreignHost
            ? "LOW"
            : ambiguous && !email.isOnOfficialDomain
              ? "AMBIGUOUS"
              : email.confidenceStatus,
        };
      }),
    };
  }

  private dedupe(emails: EmailCandidate[]) {
    const byAddress = new Map<string, EmailCandidate>();
    for (const email of emails) {
      const current = byAddress.get(email.normalizedEmail);
      if (!current || rank(email) > rank(current)) byAddress.set(email.normalizedEmail, email);
    }
    return [...byAddress.values()];
  }

  private toCandidate(
    address: string,
    sourceType: EmailCandidate["sourceType"],
    extractionMethod: EmailCandidate["extractionMethod"],
    sourceUrl: string | null,
    title: string | null,
    website: string | null,
    genericInbox: boolean,
    mailto: boolean,
  ): EmailCandidate {
    const normalized = address.trim().toLowerCase();
    const onDomain = isSameSite(normalized, website);
    return {
      emailAddress: normalized,
      normalizedEmail: normalized,
      sourceUrl,
      sourceType,
      extractionMethod,
      confidenceStatus: onDomain ? "HIGH" : mailto ? "MEDIUM" : "LOW",
      verificationStatus: "SYNTAX_VALID",
      isOnOfficialDomain: onDomain,
      /* Decided once the whole crawl is known: it needs the page verdict, and
         that is only settled after every site has been read. */
      isThirdParty: false,
      isGenericInbox: genericInbox,
      pageTitle: title,
    };
  }

  /**
   * Crawl one site, from the URL the creator published.
   *
   * Returns the robot rules it read along with the pages, so a caller that needs
   * the site root later can check it without fetching `robots.txt` again.
   * `rules: null` means the site was skipped before robots could be read.
   */
  private async scanSite(
    startUrl: string,
    notes: string[],
  ): Promise<{ pages: { url: string; body: string }[]; rules: RobotRules | null; chain: string[] }> {
    let origin: URL;
    try {
      origin = new URL(startUrl);
    } catch {
      notes.push(`Skipped an invalid website URL`);
      return { pages: [], rules: null, chain: [] };
    }
    const robotsUrl = `${origin.origin}/robots.txt`;
    const robotsResponse = await this.options.fetchText(robotsUrl);
    let rules: RobotRules = { allow: [], disallow: [] };
    if (!robotsResponse.ok) {
      if (!/404/.test(robotsResponse.error)) {
        notes.push(`Skipped ${origin.hostname} because robots.txt could not be read`);
        return { pages: [], rules: null, chain: [] };
      }
    } else if (robotsResponse.status === 404) {
      rules = { allow: [], disallow: [] };
    } else if (robotsResponse.status >= 400) {
      notes.push(`Skipped ${origin.hostname} because robots.txt returned ${robotsResponse.status}`);
      return { pages: [], rules: null, chain: [] };
    } else {
      rules = parseRobots(robotsResponse.body, "WayoAdsCreatorEmailFinder");
    }

    const pages: { url: string; body: string }[] = [];
    const homeAllowed = pathAllowedByRobots(origin.pathname || "/", rules);
    let homepage = "";
    let chain: string[] = [];
    if (homeAllowed) {
      const home = await this.options.fetchPage(origin.toString());
      if (home.ok && home.status < 400) {
        homepage = home.body;
        chain = home.chain ?? [home.url];
        pages.push({ url: home.url, body: home.body });
      } else if (!home.ok) {
        notes.push(home.error);
      }
    } else {
      notes.push(`robots.txt disallows the homepage for ${origin.hostname}`);
    }

    const candidates = candidateContactUrls(origin.toString(), homepage).filter((url) => url !== origin.toString());
    for (const candidate of candidates) {
      if (pages.length >= this.options.maxPages) break;
      let path = "/";
      try {
        path = new URL(candidate).pathname;
      } catch {
        continue;
      }
      if (!pathAllowedByRobots(path, rules)) {
        notes.push(`robots.txt disallows ${path}`);
        continue;
      }
      const page = await this.options.fetchPage(candidate);
      if (!page.ok) {
        notes.push(page.error);
        continue;
      }
      if (page.status >= 400 || !page.body) continue;
      pages.push({ url: page.url, body: page.body });
    }
    return { pages, rules, chain };
  }
}

function rank(email: EmailCandidate) {
  const confidence = { HIGH: 3, MEDIUM: 2, LOW: 1, AMBIGUOUS: 0 }[email.confidenceStatus];
  return confidence + (email.isOnOfficialDomain ? 2 : 0) + (email.extractionMethod === "MAILTO_LINK" ? 1 : 0);
}

/** Domain of an address, lowercased. Empty when it is not a usable address. */
function domainOfEmail(address: string) {
  return (address.split("@")[1] ?? "").trim().toLowerCase();
}
