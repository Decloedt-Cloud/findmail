import { describe, expect, it } from "vitest";
import { assessEmail, isSameSite, normalizeEmail } from "@/lib/email/normalize";
import { extractEmailsFromHtml, extractEmailsFromText } from "@/lib/email/extract";
import { canTransitionEmailStatus, emailStatusLabel, statusAfterSyntaxCheck, statusFromVerificationResult, transitionEmailStatus } from "@/lib/email/status";
import { describeJobItem } from "@/lib/jobs/item-outcome";
import { emptyVerificationOutcomeSummary, tallyVerificationResult, verificationOutcomeFromPayload } from "@/lib/jobs/verify-summary";
import { chooseOfficialWebsite, classifyUrl, extractUrls, isFreeMailHost } from "@/lib/email/website";
import {
  hunterEmailsFromResponse,
  mapInstantlyVerification,
  mapNeverBounceResult,
  mapZeroBounceStatus,
  verificationProviderFromEnv,
} from "@/lib/email/providers";
import { EmailDiscoveryService, metadataText } from "@/lib/email/discovery";
import { channelOriginLabel, emailOriginLabel, matchableEmails, pickPrimaryEmail, pickVerifiedEmail, usablePublicEmails, verifiedPublicEmails } from "@/lib/creators/email";

describe("email normalization", () => {
  it("normalizes case and mailto query strings", () => {
    expect(normalizeEmail("  Mailto:Hello@Brand.com?subject=Hi ")).toBe("hello@brand.com");
  });

  it("rejects placeholders and keeps generic business inboxes", () => {
    expect(assessEmail("youremail@example.com").placeholder).toBe(true);
    expect(assessEmail("logo@2x.png").validSyntax).toBe(false);
    const info = assessEmail("info@brand.com");
    expect(info.validSyntax).toBe(true);
    expect(info.placeholder).toBe(false);
    expect(info.genericInbox).toBe(true);
  });

  it("prefers a named address when a generic inbox is also published", () => {
    const primary = pickPrimaryEmail([
      { verificationStatus: "VERIFIED", confidenceStatus: "HIGH", isGenericInbox: true, normalizedEmail: "info@brand.com" },
      { verificationStatus: "SYNTAX_VALID", confidenceStatus: "MEDIUM", isGenericInbox: false, normalizedEmail: "ada@brand.com" },
    ]);
    expect(primary?.normalizedEmail).toBe("ada@brand.com");
  });

  it("keeps every needs-review address when none is verified", () => {
    const ranked = usablePublicEmails([
      { verificationStatus: "NEEDS_REVIEW", confidenceStatus: "LOW", isGenericInbox: true, normalizedEmail: "info@brand.com" },
      { verificationStatus: "NEEDS_REVIEW", confidenceStatus: "MEDIUM", isGenericInbox: false, normalizedEmail: "ada@brand.com" },
      { verificationStatus: "INVALID", confidenceStatus: "LOW", isGenericInbox: false, normalizedEmail: "old@brand.com" },
    ]);
    expect(ranked.map((email) => email.normalizedEmail)).toEqual(["ada@brand.com", "info@brand.com"]);
    expect(pickPrimaryEmail(ranked)?.normalizedEmail).toBe("ada@brand.com");
    expect(verifiedPublicEmails(ranked)).toEqual([]);
    expect(pickVerifiedEmail(ranked)).toBeNull();
  });

  it("keeps a match address until Gmail says the mailbox does not exist", () => {
    const emails = [
      { verificationStatus: "SYNTAX_VALID" as const, confidenceStatus: "MEDIUM" as const, emailAddress: "ada@brand.com" },
      { verificationStatus: "INVALID" as const, confidenceStatus: "LOW" as const, verificationProvider: "gmail-bounce", emailAddress: "gone@brand.com" },
      { verificationStatus: "UNKNOWN" as const, confidenceStatus: "HIGH" as const, emailAddress: "press@brand.com" },
    ];
    expect(matchableEmails(emails).map((email) => email.emailAddress)).toEqual(["ada@brand.com", "press@brand.com"]);
  });

  /* Measured: a short link landed on `paypal.com` and the crawl kept
     `service@paypal.com` as the channel's contact. The channel stayed proposable
     because the only bar was INVALID / NOT_FOUND, so an advertiser could be
     offered a creator whose single address was the platform's help desk. */
  it("never proposes an address that belongs to the page it was read on", () => {
    const emails = [
      {
        verificationStatus: "NEEDS_REVIEW" as const,
        confidenceStatus: "LOW" as const,
        isThirdParty: true,
        emailAddress: "service@paypal.com",
      },
    ];
    expect(matchableEmails(emails)).toEqual([]);
    expect(usablePublicEmails(emails)).toEqual([]);
    expect(pickPrimaryEmail(emails)).toBeNull();
    /* Not even a provider confirmation makes somebody else's inbox the
       creator's contact. */
    expect(verifiedPublicEmails([{ ...emails[0]!, verificationStatus: "VERIFIED" as const }])).toEqual([]);
  });

  it("still proposes the creator's own address beside a third party's", () => {
    const emails = [
      { verificationStatus: "NEEDS_REVIEW" as const, confidenceStatus: "LOW" as const, isThirdParty: true, emailAddress: "billetterie@casinodeparis.fr" },
      { verificationStatus: "SYNTAX_VALID" as const, confidenceStatus: "MEDIUM" as const, isThirdParty: false, emailAddress: "anne@anne-roumanoff.com" },
    ];
    expect(matchableEmails(emails).map((email) => email.emailAddress)).toEqual(["anne@anne-roumanoff.com"]);
  });

  it("hands Wayo only an address a provider confirmed", () => {
    const emails = [
      { verificationStatus: "VERIFIED" as const, confidenceStatus: "HIGH" as const, isGenericInbox: true, normalizedEmail: "info@brand.com" },
      { verificationStatus: "SYNTAX_VALID" as const, confidenceStatus: "MEDIUM" as const, isGenericInbox: false, normalizedEmail: "ada@brand.com" },
      { verificationStatus: "UNKNOWN" as const, confidenceStatus: "HIGH" as const, isGenericInbox: false, normalizedEmail: "press@brand.com" },
    ];
    expect(verifiedPublicEmails(emails).map((email) => email.normalizedEmail)).toEqual(["info@brand.com"]);
    expect(pickVerifiedEmail(emails)?.normalizedEmail).toBe("info@brand.com");
  });

  it("detects the official domain without treating syntax as deliverability", () => {
    expect(isSameSite("press@brand.com", "https://www.brand.com/about")).toBe(true);
    expect(isSameSite("press@gmail.com", "https://brand.com")).toBe(false);
  });
});

describe("email extraction", () => {
  it("reads mailto links and visible text, and drops examples", () => {
    const html = `<html><title>Contact</title><a href="mailto:partnerships@brand.com">Email</a><p>example@example.com</p><p>hello [at] brand [dot] com</p></html>`;
    const found = extractEmailsFromHtml(html).map((item) => item.normalized);
    expect(found).toContain("partnerships@brand.com");
    expect(found).toContain("hello@brand.com");
    expect(found).not.toContain("example@example.com");
  });

  it("does not invent an address from a name", () => {
    expect(extractEmailsFromText("Ada Lovelace makes AI videos")).toEqual([]);
  });
});

describe("email status", () => {
  it("keeps statuses distinct and blocks illegal jumps", () => {
    expect(statusAfterSyntaxCheck(true, false)).toBe("SYNTAX_VALID");
    expect(emailStatusLabel("SYNTAX_VALID")).toBe("Found");
    expect(emailStatusLabel("VERIFIED")).toBe("Verified");
    expect(channelOriginLabel("YOUTUBE_SEARCH")).toBe("YouTube search");
    expect(emailOriginLabel("CHANNEL_DESCRIPTION")).toBe("Channel description");
    expect(emailOriginLabel("MAILTO")).toBe("Mailto link");
    expect(statusFromVerificationResult("valid")).toBe("VERIFIED");
    expect(canTransitionEmailStatus("SYNTAX_VALID", "VERIFIED")).toBe(true);
    expect(canTransitionEmailStatus("DISCOVERED", "VERIFIED")).toBe(true);
    expect(canTransitionEmailStatus("NOT_FOUND", "VERIFIED")).toBe(false);
    expect(transitionEmailStatus("DISCOVERED", "VERIFIED")).toBe("VERIFIED");
  });
});

describe("verification outcome summary", () => {
  it("tallies verified vs rejected vs unconfirmed", () => {
    const summary = emptyVerificationOutcomeSummary();
    tallyVerificationResult(summary, { status: "VERIFIED" });
    tallyVerificationResult(summary, { status: "VERIFIED" });
    tallyVerificationResult(summary, { status: "INVALID", creatorDropped: true });
    tallyVerificationResult(summary, { status: "UNKNOWN" });
    expect(summary).toEqual({
      verified: 2,
      invalid: 1,
      unknown: 1,
      needsReview: 0,
      notFound: 0,
      creatorsDropped: 1,
    });
    expect(verificationOutcomeFromPayload({ emailIds: ["a"], outcome: summary })).toEqual(summary);
  });
});

describe("job item outcomes", () => {
  it("explains verify and duplicate import results", () => {
    const verified = describeJobItem("VERIFY_EMAILS", {
      id: "1",
      externalKey: "e1",
      status: "COMPLETED",
      lastError: null,
      creatorId: "c1",
      result: { status: "INVALID", email: "a@b.com", rawStatus: "invalid", creatorDropped: true },
    });
    expect(verified.outcome).toBe("Rejected");
    expect(verified.reason).toMatch(/invalid/i);
    expect(verified.reason).toMatch(/dropped/i);

    const dup = describeJobItem("IMPORT_CHANNELS", {
      id: "2",
      externalKey: "ch1",
      status: "COMPLETED",
      lastError: null,
      creatorId: "c2",
      result: { duplicate: true, input: { channelName: "Ada" } },
    });
    expect(dup.outcome).toBe("Duplicate skipped");
    expect(dup.subject).toBe("Ada");
  });
});

describe("website selection", () => {
  it("ignores social profiles and does not treat a link hub as the official site", () => {
    const links = extractUrls("https://instagram.com/creator https://linktr.ee/creator https://tools.example.com");
    const chosen = chooseOfficialWebsite(links);
    expect(classifyUrl("https://instagram.com/creator")).toBe("social");
    expect(chosen.website).toBe("https://tools.example.com");
    expect(chosen.hubs).toEqual(["https://linktr.ee/creator"]);
  });

  it("reads a bare domain written in prose as the official site", () => {
    /* How creators actually write it. Without this the crawl had no website to
       visit and dropped the channel as unreachable. */
    const links = extractUrls("StrategeMarketing.com est la première source de marketing qui rapporte.");
    expect(links).toContain("https://StrategeMarketing.com");
    expect(chooseOfficialWebsite(links).website).toBe("https://StrategeMarketing.com");
    expect(extractUrls("Mon site : agence-nova.fr — contact@agence-nova.fr")).toContain("https://agence-nova.fr");
  });

  it("does not read a file name or an abbreviation as a website", () => {
    expect(extractUrls("Photo.png, vidéo.mp4, e.g. ceci, etc.")).toEqual([]);
    expect(extractUrls("Version 2.5 et iOS14.2")).toEqual([]);
  });

  it("does not read the domain inside an email address as a website", () => {
    /* The bare-domain reader exists because creators write "mychannel.com" in
       prose. An email address looks exactly like one, so `m4ucover@gmail.com`
       yielded `https://gmail.com` — which then won the official-website choice
       and made that same address look "on the official domain". Measured: 11
       free-mail contacts were upgraded LOW → HIGH by a backfill before this. */
    expect(extractUrls("Contact : m4ucover@gmail.com")).toEqual([]);
    expect(extractUrls("Écrivez à osky.sprawa@orange.fr pour toute demande")).toEqual([]);
    expect(extractUrls("hello@moonbug.com et www.moonbug.com")).toEqual(["https://www.moonbug.com"]);
  });

  it("refuses a mail provider as a website even when written on purpose", () => {
    /* Belt to the braces above: a creator can write "gmail.com" alone, and an
       address on that host must never be read as "on the official domain". */
    expect(classifyUrl("https://gmail.com")).toBe("email");
    expect(classifyUrl("https://orange.fr")).toBe("email");
    expect(chooseOfficialWebsite(["https://gmail.com"]).website).toBeNull();
    expect(chooseOfficialWebsite(["https://gmail.com", "https://ma-marque.fr"]).website).toBe("https://ma-marque.fr");
  });

  it("recognises a mail provider from a bare domain", () => {
    /* The repair pass reads the domain out of the address, which has no scheme.
       `new URL("gmail.com")` throws, so this used to answer "no" every time and
       a broken catalogue looked clean. */
    expect(isFreeMailHost("gmail.com")).toBe(true);
    expect(isFreeMailHost("GMAIL.COM")).toBe(true);
    expect(isFreeMailHost("orange.fr")).toBe(true);
    expect(isFreeMailHost("ma-marque.fr")).toBe(false);
    expect(isFreeMailHost("")).toBe(false);
  });

  it("still classifies a bare social profile or link hub", () => {
    expect(classifyUrl("https://instagram.com/creator")).toBe("social");
    const links = extractUrls("instagram.com/creator linktr.ee/creator");
    expect(chooseOfficialWebsite(links).hubs).toEqual(["https://linktr.ee/creator"]);
  });

  it("reports the website as unavailable when nothing qualifies", () => {
    const service = new EmailDiscoveryService({
      maxPages: 2,
      fetchPage: async () => ({ ok: false, url: "", error: "unused" }),
      fetchText: async () => ({ ok: false, url: "", error: "unused" }),
    });
    expect(service.websiteFromMetadata("Follow me on https://youtube.com/@creator").websiteStatus).toBe("UNAVAILABLE");
  });
});

describe("about links as metadata", () => {
  it("joins the description and the links into one text", () => {
    expect(metadataText("Une école de commerce.", ["em-lyon.com", "linkedin.com/school/emlyon"])).toBe(
      "Une école de commerce.\nem-lyon.com\nlinkedin.com/school/emlyon",
    );
    expect(metadataText(null, [])).toBe("");
    expect(metadataText("  ", ["em-lyon.com"])).toBe("em-lyon.com");
  });

  it("finds the site of a channel whose description carries no link", async () => {
    /* The measured case: emlyon's description is 458 characters of prose and its
       About Links carry `em-lyon.com`. The crawl had no page to visit, so the
       channel was dropped as `no-contact` while the site was one field away. */
    const fetched: string[] = [];
    const service = new EmailDiscoveryService({
      maxPages: 3,
      fetchPage: async (url) => {
        fetched.push(url);
        return url.includes("contact")
          ? { ok: true, url, status: 200, body: "<a href='mailto:contact@em-lyon.com'>Écrire</a>" }
          : { ok: true, url, status: 200, body: "<h1>emlyon</h1>" };
      },
      fetchText: async (url) => ({ ok: true, url, status: 404, body: "" }),
    });
    const outcome = await service.discover({
      description: "emlyon business school, une école de commerce à Lyon.",
      channelUrl: "https://www.youtube.com/channel/UC_x",
      links: ["em-lyon.com"],
    });
    expect(outcome.website.officialWebsiteUrl).toBe("https://em-lyon.com");
    expect(fetched.some((url) => url.includes("em-lyon.com"))).toBe(true);
    expect(outcome.emails.map((email) => email.normalizedEmail)).toContain("contact@em-lyon.com");
  });

  it("keeps a social profile found only among the links", async () => {
    const service = new EmailDiscoveryService({
      maxPages: 1,
      fetchPage: async () => ({ ok: false, url: "", error: "unused" }),
      fetchText: async () => ({ ok: false, url: "", error: "unused" }),
    });
    const outcome = await service.discover({
      description: "Créateur indépendant.",
      channelUrl: "https://www.youtube.com/channel/UC_y",
      links: ["instagram.com/creator"],
    });
    expect(outcome.socials.instagram).toBe("https://instagram.com/creator");
  });

  it("changes nothing for a channel that publishes no links", async () => {
    const service = new EmailDiscoveryService({
      maxPages: 1,
      fetchPage: async () => ({ ok: false, url: "", error: "unused" }),
      fetchText: async () => ({ ok: false, url: "", error: "unused" }),
    });
    const outcome = await service.discover({
      description: "Une chaîne de marketing.",
      channelUrl: "https://www.youtube.com/channel/UC_z",
    });
    expect(outcome.website.officialWebsiteUrl).toBeNull();
    expect(outcome.socials).toEqual({ instagram: null, twitter: null, tiktok: null });
  });
});

describe("a platform page is a presence, not the creator's site", () => {
  /* Measured on 8,797 stored sites: a marketplace shop or a streaming artist
     page was the largest class wrongly chosen as "the official website". Every
     one of them was then crawled, handed to the licensed provider as `etsy.com`
     or `spotify.com`, and used to mark that platform's own addresses as
     `isOnOfficialDomain`. */

  it("classifies the storefronts, streaming pages and payment pages", () => {
    expect(classifyUrl("https://www.etsy.com/shop/LargeFamilyLoveShop")).toBe("platform");
    expect(classifyUrl("https://open.spotify.com/artist/2kQ9Dvm6dEpxYelyRwiowy")).toBe("platform");
    expect(classifyUrl("https://music.amazon.it/artists/B009QMV9DU/welo")).toBe("platform");
    expect(classifyUrl("https://paypal.me/angeladnomada")).toBe("platform");
    expect(classifyUrl("https://www.amazon.com/shop/erikalodes")).toBe("platform");
  });

  it("classifies a catalogue that holds a page about the creator", () => {
    /* IMDb's own `?ref_=` was read as an affiliate cut, which says "a third
       party sold them this link". It is just how IMDb links itself. */
    expect(classifyUrl("https://imdb.com/name/nm2407490/?ref_=fn_al_nm_1")).toBe("platform");
    expect(classifyUrl("https://goodreads.com/user/show/145102686-gillian")).toBe("platform");
    expect(classifyUrl("https://skool.com/keepingmomsreal-4527/about")).toBe("platform");
    /* Threads reaches us as `threads.com`, not the `threads.net` the social list
       knows. It must not be stored as a crawlable site. */
    expect(classifyUrl("https://threads.com/@gillian_guidance")).toBe("platform");
  });

  it("classifies the streaming and community hosts a creator inhabits", () => {
    /* Measured as the most frequent "root" hosts: they were stored as the
       creator's own site and crawled. */
    expect(classifyUrl("https://kick.com/somecreator")).toBe("platform");
    expect(classifyUrl("https://vk.com/somecreator")).toBe("platform");
    expect(classifyUrl("https://rumble.com/c/somecreator")).toBe("platform");
    expect(classifyUrl("https://steamcommunity.com/groups/somegroup")).toBe("platform");
    expect(classifyUrl("https://www.roblox.com/games/12345")).toBe("platform");
    expect(classifyUrl("https://itunes.apple.com/fr/podcast/id123")).toBe("platform");
    /* The platforms' own short domains, which are not sites either. */
    expect(classifyUrl("https://amzn.to/3abc")).toBe("platform");
    expect(classifyUrl("https://pin.it/3abc")).toBe("platform");
  });

  it("still prefers a real site, and keeps the platform link as evidence", () => {
    const chosen = chooseOfficialWebsite(extractUrls("https://etsy.com/shop/me https://ma-marque.fr"));
    expect(chosen.website).toBe("https://ma-marque.fr");
    expect(chosen.crawlable).toBe(true);
    expect(chosen.platforms).toEqual(["https://etsy.com/shop/me"]);
  });

  it("keeps the URL when it is all the creator published, but never crawls it", async () => {
    const fetched: string[] = [];
    const domains: string[] = [];
    const service = new EmailDiscoveryService({
      maxPages: 3,
      fetchPage: async (url) => {
        fetched.push(url);
        return { ok: true, url, status: 200, body: "<title>Etsy</title>" };
      },
      fetchText: async (url) => {
        fetched.push(url);
        return { ok: true, url, status: 404, body: "" };
      },
      licensedLookup: async (domain) => {
        domains.push(domain);
        return [];
      },
    });
    const outcome = await service.discover({
      description: "Ma boutique en ligne.",
      channelUrl: "https://www.youtube.com/channel/UC_p",
      links: ["etsy.com/shop/ma-boutique"],
    });
    /* The row keeps a reachable path… */
    expect(outcome.website.officialWebsiteUrl).toBe("https://etsy.com/shop/ma-boutique");
    /* …but nothing is spent on a page that cannot carry the creator's address,
       and the licensed provider is never asked about etsy.com. */
    expect(outcome.website.crawlable).toBe(false);
    expect(fetched).toEqual([]);
    expect(domains).toEqual([]);
  });
});

describe("a page about the creator on someone else's host", () => {
  /* The measured mistake: Next Wave published the Casino de Paris ticket page
     and the venue's box office became the creator's contact. */

  it("downgrades the address it returns, without dropping it", async () => {
    const service = new EmailDiscoveryService({
      maxPages: 2,
      fetchPage: async (url) => {
        const isRoot = new URL(url).pathname === "/";
        const body = `<title>${isRoot ? "Bobino — Music-Hall" : "Anne Roumanoff — Bobino"}</title>
          <a href="mailto:billetterie@bobino.fr">Billetterie</a>`;
        return { ok: true, url, status: 200, body };
      },
      fetchText: async (url) => ({ ok: true, url, status: 404, body: "" }),
    });
    const outcome = await service.discover({
      description: "Anne Roumanoff en spectacle.",
      channelUrl: "https://www.youtube.com/channel/UC_a",
      channelName: "Anne Roumanoff",
      links: ["https://bobino.fr/event-pro/anne-roumanoff"],
    });
    const contact = outcome.emails.find((email) => email.normalizedEmail === "billetterie@bobino.fr");
    expect(contact).toBeDefined();
    /* It is the venue's address, not the performer's. Kept for a human, no
       longer claimed as belonging to the creator — and no longer counted as a
       way to reach them, so the channel is not proposed on it. */
    expect(contact?.isOnOfficialDomain).toBe(false);
    expect(contact?.isThirdParty).toBe(true);
    expect(contact?.confidenceStatus).toBe("LOW");
    expect(contact?.verificationStatus).toBe("NEEDS_REVIEW");
  });

  it("leaves a producer's own site untouched when the root brand matches", async () => {
    const service = new EmailDiscoveryService({
      maxPages: 2,
      fetchPage: async (url) => {
        const isRoot = new URL(url).pathname === "/";
        const body = `<title>${isRoot ? "Four and Half | Property Management Company" : "The Property Management Show"}</title>
          <a href="mailto:hello@fourandhalf.com">Contact</a>`;
        return { ok: true, url, status: 200, body };
      },
      fetchText: async (url) => ({ ok: true, url, status: 404, body: "" }),
    });
    const outcome = await service.discover({
      description: "Le podcast de la gestion locative.",
      channelUrl: "https://www.youtube.com/channel/UC_f",
      channelName: "The Property Management Show",
      links: ["https://fourandhalf.com/property-management-podcast"],
    });
    const contact = outcome.emails.find((email) => email.normalizedEmail === "hello@fourandhalf.com");
    expect(contact?.isOnOfficialDomain).toBe(true);
    expect(contact?.confidenceStatus).toBe("HIGH");
  });
});

describe("a shortened link is a pointer, not a site", () => {
  /* Measured: `bit.ly` was the most frequent host among the 6 774 rows stored
     as the creator's own site (91). The crawl followed the redirect fine, but
     the address was compared to `bit.ly`, so a real contact was stored `LOW`,
     and the licensed provider was asked about `bit.ly`. */

  it("keeps the published short link as the stored site and crawls it", () => {
    expect(classifyUrl("https://bit.ly/3abcXYZ")).toBe("shortener");
    const chosen = chooseOfficialWebsite(extractUrls("https://bit.ly/3abcXYZ"));
    expect(chosen.website).toBe("https://bit.ly/3abcXYZ");
    expect(chosen.crawlable).toBe(true);
    expect(chosen.shorteners).toEqual(["https://bit.ly/3abcXYZ"]);
  });

  it("judges the contact against the site it lands on, not the pointer", async () => {
    const domains: string[] = [];
    const service = new EmailDiscoveryService({
      maxPages: 1,
      fetchPage: async (url) => ({
        ok: true,
        /* What `safeFetch` returns after following the redirect. */
        url: url.startsWith("https://bit.ly/") ? "https://ma-boutique.fr/" : url,
        status: 200,
        body: "<title>Ma Boutique</title><a href='mailto:contact@ma-boutique.fr'>Écrire</a>",
      }),
      fetchText: async (url) => ({ ok: true, url, status: 404, body: "" }),
      licensedLookup: async (domain) => {
        domains.push(domain);
        return [];
      },
    });
    const outcome = await service.discover({
      description: "Ma boutique en ligne.",
      channelUrl: "https://www.youtube.com/channel/UC_s",
      links: ["bit.ly/3abcXYZ"],
    });
    /* The published link is kept as the channel published it… */
    expect(outcome.website.officialWebsiteUrl).toBe("https://bit.ly/3abcXYZ");
    /* …the contact belongs to the destination… */
    const contact = outcome.emails.find((email) => email.normalizedEmail === "contact@ma-boutique.fr");
    expect(contact?.isOnOfficialDomain).toBe(true);
    expect(contact?.confidenceStatus).toBe("HIGH");
    /* …and the provider is asked about the destination, never about bit.ly. */
    expect(domains).toEqual(["ma-boutique.fr"]);
  });

  /* Measured: a reconciliation run landed on `paypal.com` and `docs.google.com`
     and would have queried the licensed provider about those hosts. Any address
     on such a page belongs to the platform, not to the channel. */
  it("treats a landing on a payment page as somebody else's site", async () => {
    const domains: string[] = [];
    const service = new EmailDiscoveryService({
      maxPages: 1,
      fetchPage: async (url) => ({
        ok: true,
        url: url.startsWith("https://bit.ly/") ? "https://www.paypal.com/donate/?hosted_button_id=X" : url,
        status: 200,
        body: "<a href='mailto:service@paypal.com'>Support</a>",
      }),
      fetchText: async (url) => ({ ok: true, url, status: 404, body: "" }),
      licensedLookup: async (domain) => {
        domains.push(domain);
        return [];
      },
    });
    const outcome = await service.discover({
      description: "Soutenir la chaîne.",
      channelUrl: "https://www.youtube.com/channel/UC_pay",
      links: ["https://bit.ly/3paypal"],
      channelName: "Raising Cades",
    });

    expect(outcome.website.resolvedWebsiteUrl).toBe("https://www.paypal.com/donate/?hosted_button_id=X");
    expect(outcome.website.thirdPartyPage).toBe(true);
    /* The platform's inbox is not the creator's contact: downgraded, not dropped,
       and flagged so no catalog query counts it. */
    const support = outcome.emails.find((email) => email.normalizedEmail === "service@paypal.com");
    expect(support?.confidenceStatus).toBe("LOW");
    expect(support?.isOnOfficialDomain).toBe(false);
    expect(support?.isThirdParty).toBe(true);
    /* And the platform's host is never handed to the licensed provider. */
    expect(domains).toEqual([]);
  });

  it("never asks the licensed provider about a shortener that does not resolve", async () => {
    const domains: string[] = [];
    const service = new EmailDiscoveryService({
      maxPages: 1,
      fetchPage: async (url) => ({ ok: false, url, error: "Response is too large" }),
      fetchText: async (url) => ({ ok: true, url, status: 404, body: "" }),
      licensedLookup: async (domain) => {
        domains.push(domain);
        return [{ email: "contact@bit.ly" }];
      },
    });
    const outcome = await service.discover({
      description: "Un lien raccourci.",
      channelUrl: "https://www.youtube.com/channel/UC_t",
      links: ["https://bit.ly/3unresolved"],
    });
    expect(domains).toEqual([]);
    expect(outcome.emails).toEqual([]);
  });

  it("tells a reached site from an unreachable one", async () => {
    /* A caller that rewrites stored confidence must be able to tell "reached,
       the address is right" from "never reached". Reading the second as a
       verdict demoted six legitimate contacts in a real run. */
    const reachable = new EmailDiscoveryService({
      maxPages: 1,
      fetchPage: async (url) => ({
        ok: true,
        url: url.startsWith("https://bit.ly/") ? "https://ma-boutique.fr/" : url,
        status: 200,
        body: "<title>Ma Boutique</title>",
      }),
      fetchText: async (url) => ({ ok: true, url, status: 404, body: "" }),
    });
    const ok = await reachable.discover({
      description: "Ma boutique.",
      channelUrl: "https://www.youtube.com/channel/UC_r",
      links: ["https://bit.ly/3reachable"],
    });
    expect(ok.website.resolvedWebsiteUrl).toBe("https://ma-boutique.fr/");

    const unreachable = new EmailDiscoveryService({
      maxPages: 1,
      /* robots.txt unreadable: the scan gives up before any page. */
      fetchText: async () => ({ ok: false, url: "", error: "Fetch failed" }),
      fetchPage: async (url) => ({ ok: false, url, error: "unused" }),
    });
    const blind = await unreachable.discover({
      description: "Ma boutique.",
      channelUrl: "https://www.youtube.com/channel/UC_b",
      links: ["https://bit.ly/3unreachable"],
    });
    expect(blind.website.resolvedWebsiteUrl).toBeNull();
  });

  /* Measured: a reconciliation run on the eight channels whose descriptions
     named another site crawled that site instead of the stored pointer, so all
     eight "landed" on `jonathanmacdonald.com/?page_id=5` and their contacts were
     judged against a page that had nothing to do with them. */
  it("crawls the URL the caller stored, not the one the description names", async () => {
    const fetched: string[] = [];
    const service = new EmailDiscoveryService({
      maxPages: 1,
      fetchPage: async (url) => {
        fetched.push(url);
        return {
          ok: true,
          url: url.startsWith("https://bit.ly/") ? "https://ma-boutique.fr/" : url,
          status: 200,
          body: "<html><body>contact@ma-boutique.fr</body></html>",
        };
      },
      fetchText: async (url) => ({ ok: true, url, status: 404, body: "" }),
    });

    const outcome = await service.discover({
      description: "Aussi sur https://autre-site.example/page",
      channelUrl: "https://www.youtube.com/channel/UC_forced",
      links: ["https://bit.ly/3stored"],
      forceWebsite: "https://bit.ly/3stored",
    });

    expect(fetched).toContain("https://bit.ly/3stored");
    expect(fetched.some((url) => url.includes("autre-site.example"))).toBe(false);
    expect(outcome.website.officialWebsiteUrl).toBe("https://bit.ly/3stored");
    expect(outcome.website.resolvedWebsiteUrl).toBe("https://ma-boutique.fr/");
  });
});

describe("optional providers", () => {
  it("stays unconfigured without credentials and does not claim verification", async () => {
    const provider = verificationProviderFromEnv({ provider: "zerobounce", apiKey: "" });
    expect(provider.configured).toBe(false);
    await expect(provider.verify("a@b.com")).rejects.toThrow(/not configured/);
    expect(mapZeroBounceStatus("catch-all")).toBe("unknown");
    expect(mapNeverBounceResult("invalid")).toBe("invalid");
    expect(mapInstantlyVerification("verified", false)).toBe("valid");
    expect(mapInstantlyVerification("verified", true)).toBe("unknown");
    expect(mapInstantlyVerification("invalid")).toBe("invalid");
    expect(mapInstantlyVerification("pending")).toBe("unknown");
  });

  it("calls Instantly and polls while the verification is pending", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/email-verification") && init?.method === "POST") {
        return new Response(JSON.stringify({ verification_status: "pending", catch_all: "pending" }), { status: 200 });
      }
      return new Response(JSON.stringify({ verification_status: "verified", catch_all: false }), { status: 200 });
    }) as typeof fetch;
    const sleeps: number[] = [];
    const provider = verificationProviderFromEnv(
      { provider: "instantly", apiKey: "test-key" },
      fetchImpl,
      { sleep: async (ms) => { sleeps.push(ms); }, maxPolls: 3 },
    );
    expect(provider.configured).toBe(true);
    const result = await provider.verify("ada@brand.com");
    expect(result.outcome).toBe("valid");
    expect(result.rawStatus).toContain("verified");
    expect(calls[0]).toMatch(/^POST /);
    expect(calls[1]).toMatch(/email-verification\/ada%40brand\.com$/);
    expect(sleeps).toEqual([2000]);
  });

  it("reads only emails returned by a licensed domain search", () => {
    const emails = hunterEmailsFromResponse({ data: { emails: [{ value: "press@brand.com", sources: [{ uri: "https://brand.com/contact" }] }] } });
    expect(emails).toEqual([{ email: "press@brand.com", sourceUrl: "https://brand.com/contact" }]);
  });
});
