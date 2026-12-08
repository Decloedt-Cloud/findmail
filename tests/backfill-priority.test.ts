import { describe, expect, it } from "vitest";
import {
  BACKFILL_HELD_RETRY_DAYS,
  backfillStillHeld,
  heldLastOrder,
  heldWaitingWhere,
  parkedRetryWhere,
} from "@/lib/icp/backfill-priority";

const settled = {
  languageDue: true,
  languageSettled: true,
  averageViews: 12_000,
  lastActiveAt: "2026-11-30T10:00:00.000Z",
  recentVideos: 12,
};

describe("backfill hold", () => {
  it("does not hold a channel whose read settled everything", () => {
    expect(backfillStillHeld(settled)).toBe(false);
  });

  it("holds a channel whose language read was inconclusive", () => {
    expect(backfillStillHeld({ ...settled, languageSettled: false })).toBe(true);
  });

  it("holds a channel that still misses views, even with the language settled", () => {
    expect(
      backfillStillHeld({ ...settled, languageDue: false, averageViews: null, lastActiveAt: null }),
    ).toBe(true);
    expect(backfillStillHeld({ ...settled, languageDue: false, lastActiveAt: null })).toBe(true);
  });

  it("holds a channel whose videos were due and absent", () => {
    expect(backfillStillHeld({ ...settled, languageDue: false, recentVideos: 0 })).toBe(true);
  });

  it("does not hold a channel read for videos only when the videos came back", () => {
    expect(backfillStillHeld({ ...settled, languageDue: false, recentVideos: 5 })).toBe(false);
  });

  it("ignores an old language read that is no longer due", () => {
    // The language was settled by an earlier run; this read only filled videos.
    expect(backfillStillHeld({ ...settled, languageDue: false, languageSettled: false })).toBe(false);
  });
});

describe("held channel eligibility", () => {
  const now = new Date("2026-12-08T08:10:00.000Z");

  it("accepts a channel never held", () => {
    expect(heldWaitingWhere(now)).toEqual({
      OR: [{ backfillHeldAt: null }, { backfillHeldAt: { lt: expect.any(Date) } }],
    });
  });

  it("waits a full retry window before reading a held channel again", () => {
    const where = heldWaitingWhere(now, 7);
    const clauses = (where.OR ?? []) as Array<{ backfillHeldAt: null | { lt: Date } }>;
    const cutoff = clauses[1].backfillHeldAt as { lt: Date };
    expect(now.getTime() - cutoff.lt.getTime()).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it("retries the next lot when the window is zero", () => {
    const cutoff = (heldWaitingWhere(now, 0).OR as Array<{ backfillHeldAt: null | { lt: Date } }>)[1]
      .backfillHeldAt as { lt: Date };
    expect(cutoff.lt.getTime()).toBe(now.getTime());
  });

  it("uses a sensible default window", () => {
    expect(BACKFILL_HELD_RETRY_DAYS).toBeGreaterThanOrEqual(1);
  });

  it("targets only the expired holds when filling a lot with retries", () => {
    const where = parkedRetryWhere(now, 7);
    const filter = where.backfillHeldAt as { not: null; lt: Date };
    expect(filter.not).toBeNull();
    expect(now.getTime() - filter.lt.getTime()).toBe(7 * 24 * 60 * 60 * 1000);
  });
});

describe("held channels sort last", () => {
  it("puts null (never held) before any date", () => {
    // PostgreSQL sorts NULLs last on ASC; without `nulls: "first"` the held
    // channels would come first, which is the bug this ordering fixes.
    expect(heldLastOrder).toEqual({ backfillHeldAt: { sort: "asc", nulls: "first" } });
  });
});
