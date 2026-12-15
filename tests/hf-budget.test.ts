import { describe, expect, it } from "vitest";
import {
  HF_BUDGET_BASE_MS,
  HF_BUDGET_CEILING_MS,
  HF_BUDGET_MS_PER_CHANNEL,
  HF_INGEST_CEILING,
  HF_INGEST_DEFAULT_TARGET,
  HF_SAMPLE_MS_PER_PAGE,
  clampHfTarget,
  hfMaxPages,
  hfRunBudgetMs,
  hfSamplingBudgetMs,
} from "@/lib/hf/budget";

describe("hf ingest target", () => {
  it("keeps a normal target as asked", () => {
    expect(clampHfTarget(1000)).toBe(1000);
    expect(clampHfTarget("5000")).toBe(5000);
    expect(clampHfTarget(10000)).toBe(10000);
  });

  it("refuses a value outside the field's range", () => {
    expect(clampHfTarget(0)).toBe(1);
    expect(clampHfTarget(-3)).toBe(1);
    expect(clampHfTarget("not a number")).toBe(1);
    expect(clampHfTarget(HF_INGEST_CEILING + 1)).toBe(HF_INGEST_CEILING);
  });

  it("floors a fractional value instead of rounding up", () => {
    expect(clampHfTarget(12.9)).toBe(12);
  });

  it("lets the operator ask for far more than the old thousand", () => {
    expect(HF_INGEST_CEILING).toBeGreaterThanOrEqual(10_000);
    expect(HF_INGEST_DEFAULT_TARGET).toBeLessThanOrEqual(HF_INGEST_CEILING);
  });
});

describe("hf run budget", () => {
  it("grows with the target", () => {
    const small = hfRunBudgetMs(1000);
    const large = hfRunBudgetMs(10_000);
    expect(large).toBeGreaterThan(small);
    expect(small).toBeGreaterThanOrEqual(HF_BUDGET_BASE_MS);
  });

  it("budgets the paced calls plus the fixed overhead and the sampling phase", () => {
    expect(hfRunBudgetMs(1000)).toBe(
      HF_BUDGET_BASE_MS + hfSamplingBudgetMs(1000) + 1000 * HF_BUDGET_MS_PER_CHANNEL,
    );
  });

  it("stops growing at the ceiling instead of holding a worker for days", () => {
    expect(hfRunBudgetMs(1_000_000)).toBe(HF_BUDGET_CEILING_MS);
  });

  it("treats a broken target as no work rather than an infinite budget", () => {
    expect(hfRunBudgetMs(0)).toBe(HF_BUDGET_BASE_MS);
    expect(hfRunBudgetMs(Number.NaN)).toBe(HF_BUDGET_BASE_MS);
  });

  it("honours an overridden pace", () => {
    const sampling = hfSamplingBudgetMs(1000, { rowsPerChannel: 1, minPages: 1, msPerPage: 1 });
    expect(
      hfRunBudgetMs(1000, { baseMs: 0, msPerChannel: 1000, rowsPerChannel: 1, minPages: 1, msPerPage: 1 }),
    ).toBe(sampling + 1_000_000);
  });
});

describe("hf page budget", () => {
  it("scales with the target so the page budget stops being the real ceiling", () => {
    expect(hfMaxPages(10_000)).toBeGreaterThan(hfMaxPages(1_000));
  });

  it("keeps the floor for a small target", () => {
    expect(hfMaxPages(1)).toBeGreaterThanOrEqual(900);
    expect(hfMaxPages(1000)).toBe(900);
  });

  it("reads enough rows to keep the target at the usual keep rate", () => {
    // 50 rows per kept channel, 100 rows a page. At the measured ~1-in-37 keep
    // rate, 2,500 pages read ~6,750 in-band rows, so a 5,000 target is reached.
    expect(hfMaxPages(5000)).toBe(2500);
  });

  it("never asks for zero pages", () => {
    expect(hfMaxPages(0)).toBeGreaterThanOrEqual(1);
    expect(hfMaxPages(Number.NaN)).toBeGreaterThanOrEqual(1);
  });
});

describe("hf sampling budget", () => {
  it("prices the page cap at the sampler's pace", () => {
    expect(hfSamplingBudgetMs(5000)).toBe(2500 * HF_SAMPLE_MS_PER_PAGE);
  });

  it("grows with the target", () => {
    expect(hfSamplingBudgetMs(10_000)).toBeGreaterThan(hfSamplingBudgetMs(1_000));
  });

  it("covers the sampling phase before any candidate is browsed", () => {
    const total = hfRunBudgetMs(2000) + hfSamplingBudgetMs(2000);
    expect(total).toBeGreaterThan(hfRunBudgetMs(2000));
  });
});
