import { describe, expect, it } from "vitest";

import { pruneReason } from "@/lib/creators/prune";

/** Long past the default grace, so age never explains a "keep". */
const old = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
const fresh = new Date(Date.now() - 60 * 1000);

describe("pruneReason", () => {
  it("keeps a reachable creator whatever the crawl status says", () => {
    /* Socials are proposable per `USABLE_CONTACT`. A stale NOT_FOUND written by an
       older crawl must not turn a live row into a prune candidate. */
    expect(pruneReason({ emailCount: 1, emailSearchStatus: "FOUND", discoveredAt: old })).toBeNull();
    expect(
      pruneReason({
        instagramUrl: "https://instagram.com/x",
        emailSearchStatus: "NOT_FOUND",
        discoveredAt: old,
      }),
    ).toBeNull();
  });

  it("removes a row with no path at all", () => {
    expect(pruneReason({ discoveredAt: old })).toBe("no-contact-path");
    expect(pruneReason({ officialWebsiteUrl: "   ", discoveredAt: old })).toBe("no-contact-path");
    expect(pruneReason({ officialWebsiteUrl: "" })).toBe("no-contact-path");
  });

  it("keeps a site-backed row the crawl has not finished with", () => {
    /* NOT_SEARCHED is the queue: the address search has not run yet. */
    expect(
      pruneReason({ officialWebsiteUrl: "https://ada.test", emailSearchStatus: "NOT_SEARCHED", discoveredAt: old }),
    ).toBeNull();
    /* An address exists, it simply needs a human look. */
    expect(
      pruneReason({ officialWebsiteUrl: "https://ada.test", emailSearchStatus: "NEEDS_REVIEW", discoveredAt: old }),
    ).toBeNull();
    /* No status at all is unknown, not "finished". */
    expect(pruneReason({ officialWebsiteUrl: "https://ada.test", discoveredAt: old })).toBeNull();
  });

  it("expires a site-backed row only once the crawl answered and the grace passed", () => {
    expect(
      pruneReason({ officialWebsiteUrl: "https://ada.test", emailSearchStatus: "NOT_FOUND", discoveredAt: old }),
    ).toBe("site-crawl-exhausted");
    /* Inside the grace the row is still racing a retry. */
    expect(
      pruneReason({ officialWebsiteUrl: "https://ada.test", emailSearchStatus: "NOT_FOUND", discoveredAt: fresh }),
    ).toBeNull();
  });

  it("never expires a row it cannot date", () => {
    expect(
      pruneReason({ officialWebsiteUrl: "https://ada.test", emailSearchStatus: "NOT_FOUND" }),
    ).toBeNull();
    expect(
      pruneReason({ officialWebsiteUrl: "https://ada.test", emailSearchStatus: "NOT_FOUND", discoveredAt: new Date("nope") }),
    ).toBeNull();
  });

  it("honours an explicit grace window", () => {
    const row = { officialWebsiteUrl: "https://ada.test", emailSearchStatus: "NOT_FOUND", discoveredAt: old };
    expect(pruneReason(row, new Date(), 90)).toBeNull();
    expect(pruneReason(row, new Date(), 7)).toBe("site-crawl-exhausted");
  });
});
