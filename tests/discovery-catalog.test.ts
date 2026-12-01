import { describe, expect, it } from "vitest";
import { DISCOVERY_COUNTRIES, DISCOVERY_COUNTRY_CODES, DISCOVERY_DOMAINS, discoveryDomainLabel } from "@/lib/discovery-catalog";
import { DOMAIN_PATHS } from "@/lib/icp/domain-taxonomy";

describe("discovery domains", () => {
  it("covers every taxonomy path with a YouTube query", () => {
    expect(DISCOVERY_DOMAINS.map((domain) => domain.id)).toEqual([...DOMAIN_PATHS]);
    for (const domain of DISCOVERY_DOMAINS) {
      expect(domain.query.trim().length).toBeGreaterThan(0);
      expect(domain.label).toBe(discoveryDomainLabel(domain.id));
    }
  });

  it("labels paths without trailing general segments", () => {
    expect(discoveryDomainLabel("fashion/footwear/general")).toBe("Fashion · Footwear");
    expect(discoveryDomainLabel("entertainment/general/general")).toBe("Entertainment");
    expect(discoveryDomainLabel("health/mental-health/general")).toBe("Health · Mental Health");
  });
});

describe("discovery countries", () => {
  it("matches the Wayo Ads matching country list", () => {
    expect(DISCOVERY_COUNTRY_CODES).toEqual(expect.arrayContaining(["FR", "US", "AE", "MA", "XK"]));
    expect(DISCOVERY_COUNTRY_CODES).not.toEqual(expect.arrayContaining(["IN", "NG", "CN"]));
    expect(DISCOVERY_COUNTRIES.some((country) => country.code === "FR" && country.name === "France")).toBe(true);
    expect(new Set(DISCOVERY_COUNTRIES.map((country) => country.code)).size).toBe(DISCOVERY_COUNTRIES.length);
  });
});
