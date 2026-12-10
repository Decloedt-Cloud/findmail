import { describe, expect, it } from "vitest";
import type { EmailCandidate } from "@/lib/email/discovery";
import { hasUsableContact, storableEmails, usableEmailOf } from "@/lib/creators/contact-probe";

function candidate(emailAddress: string): EmailCandidate {
  const normalized = emailAddress.trim().toLowerCase();
  return {
    emailAddress: normalized,
    normalizedEmail: normalized,
    sourceUrl: "https://example.test",
    sourceType: "PUBLIC_PAGE",
    extractionMethod: "VISIBLE_TEXT",
    confidenceStatus: "HIGH",
    verificationStatus: "SYNTAX_VALID",
    isOnOfficialDomain: true,
    isThirdParty: false,
    isGenericInbox: false,
    pageTitle: null,
  };
}

function outcome(
  emails: EmailCandidate[],
  socials: { instagram: string | null; twitter: string | null; tiktok: string | null } = {
    instagram: null,
    twitter: null,
    tiktok: null,
  },
) {
  return { emails, socials };
}

describe("hasUsableContact", () => {
  it("needs one address or one social profile", () => {
    expect(hasUsableContact(null)).toBe(false);
    expect(hasUsableContact(outcome([]))).toBe(false);
    expect(hasUsableContact(outcome([candidate("hello@ada.fr")]))).toBe(true);
    expect(hasUsableContact(outcome([], { instagram: "https://instagram.com/ada", twitter: null, tiktok: null }))).toBe(true);
    expect(hasUsableContact(outcome([], { instagram: null, twitter: "https://twitter.com/ada", tiktok: null }))).toBe(true);
    expect(hasUsableContact(outcome([], { instagram: null, twitter: null, tiktok: "https://tiktok.com/@ada" }))).toBe(true);
  });

  it("does not count a placeholder address as reachable", () => {
    expect(hasUsableContact(outcome([candidate("example@example.com")]))).toBe(false);
    expect(hasUsableContact(outcome([candidate("noreply")]))).toBe(false);
  });
});

describe("usableEmailOf", () => {
  it("skips addresses the store would refuse", () => {
    expect(usableEmailOf([candidate("noreply"), candidate("example@example.com")])).toBeNull();
    expect(usableEmailOf([])).toBeNull();
  });

  it("returns the first address that would be stored", () => {
    expect(usableEmailOf([candidate("noreply"), candidate("Hello@Ada.fr")])).toBe("hello@ada.fr");
  });

  /* Measured: a short link landed on a payment page and the harvest would have
     kept the channel on `service@paypal.com` — an address it cannot write to. */
  it("skips somebody else's inbox", () => {
    const support = { ...candidate("service@paypal.com"), isThirdParty: true };
    expect(usableEmailOf([support])).toBeNull();
    expect(hasUsableContact(outcome([support]))).toBe(false);
    /* A social profile still makes the channel reachable, and the flagged
       address is stored beside it for a reviewer. */
    expect(hasUsableContact(outcome([support], { instagram: "https://instagram.com/ada", twitter: null, tiktok: null }))).toBe(true);
    expect(storableEmails([support]).map((email) => email.normalizedEmail)).toEqual(["service@paypal.com"]);
  });
});

describe("storableEmails", () => {
  it("drops placeholders before they reach the database", () => {
    const kept = storableEmails([candidate("noreply"), candidate("Hello@Ada.fr")]);
    expect(kept.map((email) => email.normalizedEmail)).toEqual(["hello@ada.fr"]);
  });
});
