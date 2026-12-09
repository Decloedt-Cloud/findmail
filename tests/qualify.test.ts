import { describe, expect, it } from "vitest";
import { hasEnoughViews, isRecentlyActive, needsActivityRecheck, qualifiesForStorage } from "@/lib/youtube/qualify";

const now = new Date("2026-10-28T12:00:00.000Z");

describe("channel storage filters", () => {
  it("keeps a channel that posted within six months", () => {
    expect(isRecentlyActive("2026-07-28T12:00:00.000Z", now)).toBe(true);
    expect(isRecentlyActive("2026-10-01T00:00:00.000Z", now)).toBe(true);
    /* The point of the window: a channel that paused for a quarter and came back
       is still in. At three months this date was rejected. */
    expect(isRecentlyActive("2026-06-28T12:00:00.000Z", now)).toBe(true);
  });

  it("rejects a channel whose latest video is older than six months", () => {
    expect(isRecentlyActive("2026-04-27T12:00:00.000Z", now)).toBe(false);
    expect(isRecentlyActive(null, now)).toBe(false);
  });

  it("rejects public subscriber counts whose recent views are far lower", () => {
    expect(hasEnoughViews({ subscriberCount: 100_000, subscriberVisibility: "PUBLIC", averageViews: 300 })).toBe(false);
    expect(hasEnoughViews({ subscriberCount: 100_000, subscriberVisibility: "PUBLIC", averageViews: 2_000 })).toBe(true);
    expect(hasEnoughViews({ subscriberCount: 100_000, subscriberVisibility: "HIDDEN", averageViews: 10 })).toBe(true);
  });

  it("rereads a channel only when its last video is near the window's edge", () => {
    /* The sweep starts two weeks before the channel falls out, so the refresh
       lands inside the window rather than after it. */
    expect(needsActivityRecheck(new Date("2026-10-20T12:00:00.000Z"), now)).toBe(false);
    expect(needsActivityRecheck(new Date("2026-06-28T12:00:00.000Z"), now)).toBe(false);
    expect(needsActivityRecheck(new Date("2026-05-01T12:00:00.000Z"), now)).toBe(true);
    expect(needsActivityRecheck(null, now)).toBe(true);
  });

  it("requires both a recent video and enough views", () => {
    expect(qualifiesForStorage({
      lastActiveAt: "2026-10-01T00:00:00.000Z",
      subscriberCount: 50_000,
      subscriberVisibility: "PUBLIC",
      averageViews: 200,
      now,
    })).toBe(false);
    expect(qualifiesForStorage({
      lastActiveAt: "2026-10-01T00:00:00.000Z",
      subscriberCount: 50_000,
      subscriberVisibility: "PUBLIC",
      averageViews: 1_500,
      now,
    })).toBe(true);
  });
});
