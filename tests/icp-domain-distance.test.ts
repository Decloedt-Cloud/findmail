import { describe, expect, it } from "vitest";
import { isNearDomain, MAX_DOMAIN_DISTANCE } from "@/lib/icp/vector-search";

describe("isNearDomain", () => {
  it("keeps a channel on the domain line", () => {
    expect(isNearDomain(MAX_DOMAIN_DISTANCE)).toBe(true);
    expect(isNearDomain(0)).toBe(true);
  });

  it("drops a channel past the domain line", () => {
    expect(isNearDomain(MAX_DOMAIN_DISTANCE + 0.01)).toBe(false);
    expect(isNearDomain(1.2)).toBe(false);
  });

  it("drops a distance that is not a number", () => {
    expect(isNearDomain(Number.NaN)).toBe(false);
    expect(isNearDomain(Number.POSITIVE_INFINITY)).toBe(false);
  });
});
