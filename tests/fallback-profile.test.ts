import { describe, expect, it } from "vitest";

import { emptyListCount, fallbackProfileName, isFallbackProfile, looksLikeFallbackShape } from "@/lib/icp/fallback-profile";

/** What `fallbackChannelIcp` produced, slices included (`lib/icp/channel-icp.ts`). */
function fallbackProfile(title: string) {
  return {
    name: `${title} viewers`.slice(0, 120),
    description: `People who watch ${title}.`.slice(0, 500),
    interests: [title],
    problems: [],
    goals: [],
    useCases: [],
    productCategories: [],
  };
}

describe("fallbackProfileName", () => {
  it("derives the name the fallback wrote", () => {
    expect(fallbackProfileName("Ada Lovelace")).toBe("Ada Lovelace viewers");
  });

  it("cuts at the same 120 characters the fallback did", () => {
    const title = "a".repeat(150);
    expect(fallbackProfileName(title)).toHaveLength(120);
  });
});

describe("isFallbackProfile", () => {
  it("recognises a stored fallback profile", () => {
    expect(isFallbackProfile("Ada Lovelace", fallbackProfile("Ada Lovelace"))).toBe(true);
  });

  it("recognises one whose description was cut by a long title", () => {
    const title = "b".repeat(400);
    expect(isFallbackProfile(title, fallbackProfile(title))).toBe(true);
  });

  it("leaves a real profile alone", () => {
    expect(
      isFallbackProfile("Ada Lovelace", {
        name: "Backend engineers evaluating observability vendors",
        description: "People who specify tooling for distributed systems and resent being paged at night.",
        interests: ["observability"],
        problems: ["alert fatigue"],
        goals: ["fewer incidents"],
        useCases: ["picking a vendor"],
        productCategories: ["APM"],
      }),
    ).toBe(false);
  });

  it("does not flag a real audience that merely shares the name", () => {
    /* "Ada Lovelace viewers" is a plausible name for a model to write; the
       description is what settles it. */
    expect(
      isFallbackProfile("Ada Lovelace", {
        name: "Ada Lovelace viewers",
        description: "Engineers who come for deep dives on analytical engines.",
      }),
    ).toBe(false);
  });

  it("does not flag a profile whose name carries a different title", () => {
    expect(isFallbackProfile("Ada Lovelace", fallbackProfile("Grace Hopper"))).toBe(false);
  });

  it("ignores rows with no profile at all", () => {
    expect(isFallbackProfile("Ada Lovelace", null)).toBe(false);
    expect(isFallbackProfile("Ada Lovelace", undefined)).toBe(false);
    expect(isFallbackProfile("Ada Lovelace", "Ada Lovelace viewers")).toBe(false);
    expect(isFallbackProfile("Ada Lovelace", { name: "Ada Lovelace viewers" })).toBe(false);
  });
});

describe("looksLikeFallbackShape", () => {
  it("recognises a fallback left behind by a channel rename", () => {
    /* The stored profile names a title the channel no longer carries. */
    expect(looksLikeFallbackShape({ name: "Old Name viewers", description: "People who watch Old Name." })).toBe(true);
  });

  it("does not treat a free description as a probe hit", () => {
    expect(
      looksLikeFallbackShape({ name: "Old Name viewers", description: "Engineers who come for deep dives." }),
    ).toBe(false);
    expect(looksLikeFallbackShape({ name: "Analytical engine fans", description: "People who watch the archive." }))
      .toBe(false);
    expect(looksLikeFallbackShape(null)).toBe(false);
  });
});

describe("emptyListCount", () => {
  it("counts the four lists a real reply usually fills", () => {
    expect(emptyListCount(fallbackProfile("Ada Lovelace"))).toBe(4);
    expect(
      emptyListCount({ problems: ["a"], goals: ["b"], useCases: ["c"], productCategories: ["d"] }),
    ).toBe(0);
    /* `productCategories` is absent here, so it counts as empty too. */
    expect(emptyListCount({ problems: ["a"], goals: [], useCases: ["c"] })).toBe(2);
  });

  it("treats a non-object as nothing to corroborate", () => {
    expect(emptyListCount(null)).toBe(0);
  });
});
