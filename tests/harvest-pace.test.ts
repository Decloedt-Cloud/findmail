import { describe, expect, it, vi } from "vitest";
import { candidatesInBudget, createCallPacer, harvestFloorSeconds } from "@/lib/jobs/harvest-pace";

const okResponse = { ok: true, status: 200, json: async () => ({}) };

describe("harvest call pacer", () => {
  it("starts one call per gap, whatever the worker count", async () => {
    vi.useFakeTimers();
    const started: number[] = [];
    const pacer = createCallPacer(async () => {
      started.push(Date.now());
      return okResponse;
    }, 250);

    /* Eight workers, as in a concurrent run: the pause is on the call start, so
       the eighth call must still wait for its slot instead of bursting. */
    const calls = Array.from({ length: 8 }, (_, index) => pacer(`https://example.test/${index}`));
    await vi.runAllTimersAsync();
    await Promise.all(calls);

    expect(started).toHaveLength(8);
    for (let index = 1; index < started.length; index += 1) {
      expect(started[index]! - started[index - 1]!).toBe(250);
    }
    vi.useRealTimers();
  });

  it("lets responses overlap with the following request", async () => {
    vi.useFakeTimers();
    let finished = 0;
    const pacer = createCallPacer(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      finished += 1;
      return okResponse;
    }, 1000);

    const first = pacer("https://example.test/1");
    const second = pacer("https://example.test/2");
    await vi.advanceTimersByTimeAsync(1000);
    /* The second call was started while the first was still in flight. */
    expect(finished).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([first, second]);
    expect(finished).toBe(2);
    vi.useRealTimers();
  });

  it("adds no wait when the gap is zero", async () => {
    const fetchImpl = vi.fn(async () => okResponse);
    const pacer = createCallPacer(fetchImpl, 0);
    expect(pacer).toBe(fetchImpl);
  });

  it("counts the floor of a 1000-channel slice", () => {
    /* 1000 candidates × 3 calls (browse + up to two About reads) at 250 ms. */
    expect(harvestFloorSeconds(1000, 250)).toBe(750);
    expect(harvestFloorSeconds(1000, 600)).toBe(1800);
    expect(candidatesInBudget(45 * 60 * 1000, 250)).toBe(3600);
    expect(candidatesInBudget(12 * 60 * 1000, 250)).toBe(960);
  });
});
