import { describe, expect, it } from "vitest";
import { assessEmail, isSameSite, normalizeEmail } from "@/lib/email/normalize";
import { extractEmailsFromHtml, extractEmailsFromText } from "@/lib/email/extract";
import { canTransitionEmailStatus, emailStatusLabel, statusAfterSyntaxCheck, statusFromVerificationResult, transitionEmailStatus } from "@/lib/email/status";
import { describeJobItem } from "@/lib/jobs/item-outcome";
import { emptyVerificationOutcomeSummary, tallyVerificationResult, verificationOutcomeFromPayload } from "@/lib/jobs/verify-summary";
import { chooseOfficialWebsite, classifyUrl, extractUrls } from "@/lib/email/website";
import {
  hunterEmailsFromResponse,
  mapInstantlyVerification,
  mapNeverBounceResult,
  mapZeroBounceStatus,
  verificationProviderFromEnv,
} from "@/lib/email/providers";
import { EmailDiscoveryService } from "@/lib/email/discovery";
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
