import { describe, expect, it } from "vitest";
import { domainInputHash, domainProfileFromReply, readRecentPublicVideos } from "@/lib/icp/domain-types";
import { canonicalizeDomainPath, domainRelationship, domainsAreCompatible, isMatchingDomain } from "@/lib/icp/domain-taxonomy";

describe("domainInputHash", () => {
  it("ignores search controls but changes with the business offer", () => {
    const base = {
      brandName: "Mode",
      websiteUrl: "https://example.com",
      snapshot: { offers: [{ name: "Streetwear" }], countries: ["FR"], searchLanguages: ["fr"] },
    };
    const sameBusiness = {
      ...base,
      snapshot: { offers: [{ name: "Streetwear" }], countries: ["MA"], searchLanguages: ["ar"] },
    };
    const changedBusiness = {
      ...base,
      snapshot: { offers: [{ name: "Camera lessons" }], countries: ["FR"] },
    };
    expect(domainInputHash(base)).toBe(domainInputHash(sameBusiness));
    expect(domainInputHash(base)).not.toBe(domainInputHash(changedBusiness));
  });
});

describe("domain reply", () => {
  it("folds a more specific product into the listed branch", () => {
    expect(canonicalizeDomainPath("fashion/footwear/sneakers")).toBe("fashion/footwear/general");
    expect(canonicalizeDomainPath("entertainment/general")).toBe("entertainment/general/general");
    const read = domainProfileFromReply(
      JSON.stringify({
        path: "fashion/footwear/sneakers",
        label: "Sports shoes",
        evidence: ["Adidas sells sports shoes"],
        confidence: "0.92",
      }),
      "test",
    );
    expect(read.profile?.path).toBe("fashion/footwear/general");
    expect(read.reason).toBe("");
  });

  it("rejects a reply that never names a product", () => {
    const read = domainProfileFromReply(
      JSON.stringify({ path: "fashion/footwear/general", label: "Shoes", evidence: ["Adidas"], confidence: 0.4 }),
      "test",
    );
    expect(read.profile).toBeNull();
    expect(read.reason).toContain("confidence");
  });
});

describe("domain taxonomy", () => {
  it("distinguishes direct branches from adjacent and unrelated domains", () => {
    expect(domainRelationship("fashion/apparel/general", "fashion/apparel/streetwear")).toBe("direct_subdomain");
    expect(domainRelationship("fashion/apparel/general", "fashion/styling/general")).toBe("adjacent");
    expect(domainRelationship("fashion/apparel/general", "travel/destinations/general")).toBe("unrelated");
  });

  it("links a product domain to the content domain that speaks to its buyers", () => {
    expect(domainRelationship("fashion/footwear/general", "sports/general/general")).toBe("compatible");
    expect(domainRelationship("sports/general/general", "fashion/footwear/general")).toBe("compatible");
    expect(domainRelationship("fashion/footwear/general", "fitness/training/general")).toBe("compatible");
    expect(domainRelationship("fashion/footwear/general", "sports/running/general")).toBe("compatible");
    expect(domainRelationship("fashion/apparel/general", "beauty/skincare/general")).toBe("compatible");
    expect(domainRelationship("technology/cameras/general", "arts/photography/general")).toBe("compatible");
    expect(canonicalizeDomainPath("sports/football/highlights")).toBe("sports/football/general");
    expect(domainsAreCompatible("fashion/footwear/general", "beauty/makeup/general")).toBe(false);
    expect(isMatchingDomain("fashion/footwear/general", "sports/general/general")).toBe(true);
    expect(isMatchingDomain("fashion/apparel/general", "sports/general/general")).toBe(false);
  });
});

describe("recent video evidence", () => {
  it("keeps bounded public evidence fields", () => {
    expect(readRecentPublicVideos([
      { id: "v1", title: "Streetwear outfits", description: "How to style denim", publishedAt: "2026-01-01" },
      { id: "", title: "Missing id" },
    ])).toEqual([
      { id: "v1", title: "Streetwear outfits", description: "How to style denim", publishedAt: "2026-01-01" },
    ]);
  });
});
