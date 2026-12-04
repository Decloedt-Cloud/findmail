import { describe, expect, it } from "vitest";
import { harvestSearchPlan } from "@/lib/jobs/harvest-search-plan";
import { harvestSearchPasses } from "@/lib/youtube/audience";

const passes = harvestSearchPasses();

describe("harvest search plan", () => {
  it("walks consecutive pages of one query before changing query", () => {
    const plan = harvestSearchPlan(["a", "b", "c"], passes, 6);
    /* Two calls per group: the same term + pass twice is page 1 then page 2. */
    expect(plan.map((step) => `${step.term}|${step.pass.order ?? "relevance"}`)).toEqual([
      "a|date",
      "a|date",
      "a|relevance",
      "a|relevance",
      "b|date",
      "b|date",
    ]);
  });

  it("spends every call it is given", () => {
    expect(harvestSearchPlan(["a", "b", "c"], passes, 10)).toHaveLength(10);
    expect(harvestSearchPlan(["a"], passes, 10)).toHaveLength(10);
  });

  it("never returns more calls than the budget", () => {
    expect(harvestSearchPlan(["a", "b", "c"], passes, 3)).toHaveLength(3);
    expect(harvestSearchPlan(["a", "b", "c"], passes, 1)).toHaveLength(1);
  });

  it("keeps the wording order: the local alias is searched first", () => {
    const plan = harvestSearchPlan(["moda streetwear", "streetwear masculino", "streetwear"], passes, 6);
    expect(plan[0]?.term).toBe("moda streetwear");
    expect(new Set(plan.map((step) => step.term)).size).toBeGreaterThan(1);
  });

  it("caps the wordings at three, and drops blanks and repeats", () => {
    const plan = harvestSearchPlan(["a", "a", "", "b", "c", "d"], passes, 12);
    expect([...new Set(plan.map((step) => step.term))]).toEqual(["a", "b", "c"]);
    expect(plan.some((step) => step.term === "d")).toBe(false);
  });

  it("returns nothing when there is nothing to search", () => {
    expect(harvestSearchPlan([], passes, 10)).toEqual([]);
    expect(harvestSearchPlan(["a"], [], 10)).toEqual([]);
    expect(harvestSearchPlan(["a"], passes, 0)).toEqual([]);
  });
});
