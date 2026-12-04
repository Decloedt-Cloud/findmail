import { describe, expect, it } from "vitest";
import { selectHarvestTarget, type HarvestDomain } from "@/lib/jobs/harvest-slice";

const domains: HarvestDomain[] = [
  { id: "fashion/apparel/streetwear", label: "Streetwear", query: "streetwear" },
  { id: "beauty/skincare", label: "Skincare", query: "skincare" },
];
const countries = ["FR", "US"];

describe("selectHarvestTarget", () => {
  it("starts on the first domain of the first country", () => {
    const target = selectHarvestTarget({ domains, countries, history: [] });
    expect(target?.domain.id).toBe("fashion/apparel/streetwear");
    expect(target?.country).toBe("FR");
  });

  it("moves to the next pair once one has run", () => {
    const target = selectHarvestTarget({
      domains,
      countries,
      history: [{ domainId: "fashion/apparel/streetwear", country: "FR", at: 1_000 }],
    });
    expect(target?.domain.id).toBe("fashion/apparel/streetwear");
    expect(target?.country).toBe("US");
  });

  it("reuses the pair that waited longest once every pair has run", () => {
    const target = selectHarvestTarget({
      domains,
      countries,
      history: [
        { domainId: "fashion/apparel/streetwear", country: "FR", at: 4_000 },
        { domainId: "fashion/apparel/streetwear", country: "US", at: 1_000 },
        { domainId: "beauty/skincare", country: "FR", at: 3_000 },
        { domainId: "beauty/skincare", country: "US", at: 2_000 },
      ],
    });
    expect(target?.domain.id).toBe("fashion/apparel/streetwear");
    expect(target?.country).toBe("US");
  });

  it("ignores a pair it cannot name", () => {
    const target = selectHarvestTarget({
      domains,
      countries,
      history: [{ domainId: null, country: null, at: 9_000 }],
    });
    expect(target?.domain.id).toBe("fashion/apparel/streetwear");
    expect(target?.country).toBe("FR");
  });

  it("returns null when there is nothing to sweep", () => {
    expect(selectHarvestTarget({ domains: [], countries, history: [] })).toBeNull();
    expect(selectHarvestTarget({ domains, countries: [], history: [] })).toBeNull();
  });
});
