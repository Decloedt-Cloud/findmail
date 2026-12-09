import { describe, expect, it, vi } from "vitest";
import {
  FILL_NIGHT_UNITS,
  FILL_RUN_UNITS,
  FILL_SEARCH_CALLS,
  fillRunBudget,
  fillSearchCalls,
  fillWindowStart,
  inFillWindow,
  paceYouTubeFetch,
  paceReservedStarts,
  selectFillNiche,
  stoppedByRateLimit,
  type FillNiche,
} from "@/lib/jobs/fill-pool";

function niche(partial: Partial<FillNiche> & Pick<FillNiche, "id">): FillNiche {
  return {
    label: partial.id,
    query: partial.id.toLowerCase(),
    country: partial.country ?? "US",
    usable: 0,
    lastFilledAt: null,
    ...partial,
  };
}

describe("nightly creator pool", () => {
  it("runs from 01:00 through 05:59", () => {
    expect(inFillWindow(new Date(2026, 10, 19, 0, 59))).toBe(false);
    expect(inFillWindow(new Date(2026, 10, 19, 1, 0))).toBe(true);
    expect(inFillWindow(new Date(2026, 10, 19, 5, 30))).toBe(true);
    expect(inFillWindow(new Date(2026, 10, 19, 6, 0))).toBe(false);
    expect(inFillWindow(new Date(2026, 10, 19, 16, 30))).toBe(false);
  });

  it("anchors the night budget at 01:00", () => {
    expect(fillWindowStart(new Date(2026, 10, 19, 3, 15)).getHours()).toBe(1);
    const before = fillWindowStart(new Date(2026, 10, 19, 0, 30));
    expect(before.getDate()).toBe(18);
    expect(before.getHours()).toBe(1);
  });

  it("caps one pass at 800 and the night at 4000", () => {
    expect(fillRunBudget(0, 9000)).toBe(FILL_RUN_UNITS);
    expect(fillRunBudget(3500, 9000)).toBe(500);
    expect(fillRunBudget(FILL_NIGHT_UNITS, 9000)).toBe(0);
    expect(fillRunBudget(0, 200)).toBe(200);
    expect(fillRunBudget(0, 50)).toBe(0);
  });

  it("picks the thinnest category, then the one filled longest ago", () => {
    const chosen = selectFillNiche([
      niche({ id: "BEAUTY", usable: 4, lastFilledAt: 10 }),
      niche({ id: "FINTECH", usable: 1, lastFilledAt: 20 }),
      niche({ id: "FOOD", usable: 1, lastFilledAt: null }),
    ]);
    expect(chosen?.id).toBe("FOOD");
  });

  it("picks the thinnest market of a domain, not the same one every night", () => {
    /* Both entries are the same domain: only the market separates them. The pool
       used to hardcode US, so the second slice never existed and every run
       re-read the US result set. */
    const chosen = selectFillNiche([
      niche({ id: "FOOD", country: "US", usable: 300, lastFilledAt: 5 }),
      niche({ id: "FOOD", country: "FR", usable: 2, lastFilledAt: 900 }),
      niche({ id: "FOOD", country: "DE", usable: 40, lastFilledAt: 7 }),
    ]);
    expect(chosen?.country).toBe("FR");
  });

  it("reads one search.list call per 100 units of the run budget", () => {
    expect(fillSearchCalls(FILL_RUN_UNITS)).toBe(FILL_SEARCH_CALLS);
    expect(fillSearchCalls(800)).toBe(8);
    expect(fillSearchCalls(250)).toBe(2);
    expect(fillSearchCalls(99)).toBe(0);
    expect(fillSearchCalls(5000)).toBe(FILL_SEARCH_CALLS);
  });

  it("stops the night after a YouTube rate limit", () => {
    expect(stoppedByRateLimit([null, "YouTube Data API request failed (rateLimitExceeded)"])).toBe(true);
    expect(stoppedByRateLimit(["The nightly creator pool stopped at its unit cap."])).toBe(false);
  });

  it("spaces search.list calls further apart than other calls", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    const paced = paceYouTubeFetch(fetchImpl, 1000, 5000);
    const first = paced("https://www.googleapis.com/youtube/v3/search?q=a");
    await vi.runAllTimersAsync();
    await first;
    const channels = paced("https://www.googleapis.com/youtube/v3/channels?id=a");
    await vi.advanceTimersByTimeAsync(1000);
    await channels;
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const search = paced("https://www.googleapis.com/youtube/v3/search?q=b");
    await vi.advanceTimersByTimeAsync(3999);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await search;
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  it("keeps the rate fixed when several calls are made at once", async () => {
    /* The point of the reserved slot: three callers in the same tick must not
       fire three requests together. Concurrency overlaps latency, it does not
       raise the load on the instance. */
    vi.useFakeTimers();
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    const paced = paceReservedStarts(fetchImpl, 500);
    const all = Promise.all([paced("https://x.test/1"), paced("https://x.test/2"), paced("https://x.test/3")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(499);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    await all;
    vi.useRealTimers();
  });

  it("waits between YouTube calls", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    const paced = paceYouTubeFetch(fetchImpl, 3000);
    const first = paced("https://example.test/1");
    await vi.runAllTimersAsync();
    await first;
    const second = paced("https://example.test/2");
    await vi.advanceTimersByTimeAsync(2999);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await second;
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });
});
