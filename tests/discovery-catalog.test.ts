import { describe, expect, it } from "vitest";
import { DISCOVERY_DOMAINS, discoveryDomainLabel } from "@/lib/discovery-catalog";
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
