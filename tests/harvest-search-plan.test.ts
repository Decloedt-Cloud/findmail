import { describe, expect, it } from "vitest";
import { distinctSearchPasses, harvestSearchPlan, HARVEST_SEARCH_WORDINGS } from "@/lib/jobs/harvest-search-plan";
import { harvestSearchPasses } from "@/lib/youtube/audience";
import { searchTerms } from "@/lib/youtube/terms";

const passes = harvestSearchPasses();

describe("distinct search passes", () => {
  it("keeps both passes for a backend that applies the sort order", () => {
    expect(distinctSearchPasses(passes, false)).toHaveLength(2);
  });

  it("collapses the duplicate video passes for Invidious", () => {
    /* `harvestSearchPasses` differs only by `order`. Invidious accepts `sort_by`
       and does not apply it — a measured page came back in no date order — so the
       second pass asked the identical question and every call it spent was a
       duplicate page. */
    const kept = distinctSearchPasses(passes, true);
    expect(kept).toHaveLength(1);
    expect(kept[0]?.type).toBe("video");
  });

  it("keeps a channel pass beside a video pass", () => {
    const mixed = [{ type: "video" as const }, { type: "channel" as const }, { type: "channel" as const, order: "date" as const }];
    const kept = distinctSearchPasses(mixed, true);
    expect(kept.map((pass) => pass.type)).toEqual(["video", "channel"]);
  });

  it("reaches more pages per term once the duplicate is gone", () => {
    const terms = searchTerms("marketing", "FR");
    const both = harvestSearchPlan(terms, passes, 60);
    const one = harvestSearchPlan(terms, distinctSearchPasses(passes, true), 60);
    const pagesPerTerm = (plan: typeof both) => {
      const counts = new Map<string, number>();
      for (const step of plan) counts.set(step.term, (counts.get(step.term) ?? 0) + 1);
      return Math.min(...terms.map((term) => counts.get(term) ?? 0));
    };
    expect(pagesPerTerm(one)).toBeGreaterThan(pagesPerTerm(both));
  });
});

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

  it("caps the wordings so a huge alias list cannot crowd out depth", () => {
    const many = Array.from({ length: 30 }, (_, index) => `term${index}`);
    const plan = harvestSearchPlan(many, passes, 60);
    const used = [...new Set(plan.map((step) => step.term))];
    expect(used).toHaveLength(HARVEST_SEARCH_WORDINGS);
    expect(used.includes("term29")).toBe(false);
  });

  it("searches every wording a market actually has", () => {
    /* `marketing` in FR has four: three local aliases and the English word. The
       old cap of three dropped the last one — the wording that surfaces French
       creators who title in English — so a slice stopped itself as dry with a
       whole wording never queried. */
    const terms = searchTerms("marketing", "FR");
    expect(terms.length).toBeGreaterThan(3);
    const plan = harvestSearchPlan(terms, passes, 60);
    expect(new Set(plan.map((step) => step.term))).toEqual(new Set(terms));
  });

  it("drops blanks and repeats", () => {
    const plan = harvestSearchPlan(["a", "a", "", "b", "c", "d"], passes, 16);
    expect([...new Set(plan.map((step) => step.term))]).toEqual(["a", "b", "c", "d"]);
  });

  it("returns nothing when there is nothing to search", () => {
    expect(harvestSearchPlan([], passes, 10)).toEqual([]);
    expect(harvestSearchPlan(["a"], [], 10)).toEqual([]);
    expect(harvestSearchPlan(["a"], passes, 0)).toEqual([]);
  });
});
