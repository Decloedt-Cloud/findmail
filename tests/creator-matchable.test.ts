import { describe, expect, it } from "vitest";
import {
  ICP_MAX_SUBSCRIBERS,
  ICP_MIN_SUBSCRIBERS,
} from "@/lib/icp/audience";
import { repairableByReread, unmatchableReasons, type MatchableInput } from "@/lib/creators/matchable";

const matchable: MatchableInput = {
  hasChannelIcp: true,
  hasUsableContact: true,
  subscriberVisibility: "PUBLIC",
  subscriberCount: 50_000,
};

describe("unmatchable reasons", () => {
  it("reports nothing for a creator the catalog can propose", () => {
    expect(unmatchableReasons(matchable)).toEqual([]);
  });

  it("names a missing contact", () => {
    expect(unmatchableReasons({ ...matchable, hasUsableContact: false })).toEqual(["no-contact"]);
  });

  it("names a missing channel ICP", () => {
    expect(unmatchableReasons({ ...matchable, hasChannelIcp: false })).toEqual(["no-icp"]);
  });

  it("treats a hidden subscriber count as unknown, not as too few", () => {
    expect(
      unmatchableReasons({ ...matchable, subscriberVisibility: "HIDDEN", subscriberCount: null }),
    ).toEqual(["subscribers-unknown"]);
    expect(
      unmatchableReasons({ ...matchable, subscriberVisibility: "UNAVAILABLE", subscriberCount: null }),
    ).toEqual(["subscribers-unknown"]);
  });

  it("treats a public visibility with no count as unknown rather than in band", () => {
    expect(unmatchableReasons({ ...matchable, subscriberCount: null })).toEqual(["subscribers-unknown"]);
  });

  it("reports a count below the floor and above the ceiling", () => {
    expect(unmatchableReasons({ ...matchable, subscriberCount: ICP_MIN_SUBSCRIBERS - 1 })).toEqual([
      "subscribers-too-few",
    ]);
    expect(unmatchableReasons({ ...matchable, subscriberCount: ICP_MAX_SUBSCRIBERS + 1 })).toEqual([
      "subscribers-too-many",
    ]);
  });

  it("accepts both edges of the band", () => {
    expect(unmatchableReasons({ ...matchable, subscriberCount: ICP_MIN_SUBSCRIBERS })).toEqual([]);
    expect(unmatchableReasons({ ...matchable, subscriberCount: ICP_MAX_SUBSCRIBERS })).toEqual([]);
  });

  it("lists every failed check, contact first", () => {
    expect(
      unmatchableReasons({
        hasChannelIcp: false,
        hasUsableContact: false,
        subscriberVisibility: "PUBLIC",
        subscriberCount: 100,
      }),
    ).toEqual(["no-contact", "no-icp", "subscribers-too-few"]);
  });
});

describe("repair by re-read", () => {
  it("repairs a creator whose only problem is the missing count", () => {
    expect(repairableByReread(["subscribers-unknown"])).toBe(true);
  });

  it("does not claim a re-read fixes an out-of-band channel", () => {
    expect(repairableByReread(["subscribers-too-few"])).toBe(false);
    expect(repairableByReread(["subscribers-unknown", "no-contact"])).toBe(false);
  });

  it("does not treat a matchable creator as repairable", () => {
    expect(repairableByReread([])).toBe(false);
  });
});
