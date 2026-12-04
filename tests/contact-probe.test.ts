import { describe, expect, it } from "vitest";
import type { EmailCandidate } from "@/lib/email/discovery";
import { EMPTY_CONTACT, hasUsableContact, usableEmailOf } from "@/lib/creators/contact-probe";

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
    isGenericInbox: false,
    pageTitle: null,
  };
}

describe("hasUsableContact", () => {
  it("needs one address or one social profile", () => {
    expect(hasUsableContact(EMPTY_CONTACT)).toBe(false);
    expect(hasUsableContact(null)).toBe(false);
    expect(hasUsableContact({ ...EMPTY_CONTACT, email: "hello@ada.fr" })).toBe(true);
    expect(hasUsableContact({ ...EMPTY_CONTACT, instagram: "https://instagram.com/ada" })).toBe(true);
    expect(hasUsableContact({ ...EMPTY_CONTACT, twitter: "https://twitter.com/ada" })).toBe(true);
    expect(hasUsableContact({ ...EMPTY_CONTACT, tiktok: "https://tiktok.com/@ada" })).toBe(true);
  });
});

describe("usableEmailOf", () => {
  it("skips addresses the import would refuse", () => {
    // The build must hold the row to the same bar as the import, or a channel
    // called reachable here is deleted there.
    expect(usableEmailOf([candidate("noreply"), candidate("example@example.com")])).toBeNull();
    expect(usableEmailOf([])).toBeNull();
  });

  it("returns the first address that would be stored", () => {
    expect(usableEmailOf([candidate("noreply"), candidate("Hello@Ada.fr")])).toBe("hello@ada.fr");
  });
});
