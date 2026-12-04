import { describe, expect, it } from "vitest";
import { HARVEST_QUEUED_STALE_MS, HARVEST_STALE_GRACE_MS, isStaleHarvestRun } from "@/lib/jobs/harvest-stale";

const MAX_RUN_MS = 12 * 60 * 1000;
const now = new Date("2026-12-04T20:00:00.000Z");
const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60 * 1000);

describe("stale harvest runs", () => {
  it("keeps a run that is still inside its cap", () => {
    expect(
      isStaleHarvestRun({ status: "RUNNING", startedAt: minutesAgo(4), createdAt: minutesAgo(4) }, MAX_RUN_MS, now),
    ).toBe(false);
  });

  it("closes a run whose worker is long gone", () => {
    const past = MAX_RUN_MS + HARVEST_STALE_GRACE_MS + 60 * 1000;
    expect(
      isStaleHarvestRun({ status: "RUNNING", startedAt: minutesAgo(past / 60000), createdAt: minutesAgo(60) }, MAX_RUN_MS, now),
    ).toBe(true);
  });

  it("measures from createdAt when the worker never stamped a start", () => {
    expect(isStaleHarvestRun({ status: "RUNNING", startedAt: null, createdAt: minutesAgo(40) }, MAX_RUN_MS, now)).toBe(true);
    expect(isStaleHarvestRun({ status: "RUNNING", startedAt: null, createdAt: minutesAgo(2) }, MAX_RUN_MS, now)).toBe(false);
  });

  it("closes a queued slice the worker never picked", () => {
    const past = (HARVEST_QUEUED_STALE_MS + 60 * 1000) / 60000;
    expect(isStaleHarvestRun({ status: "QUEUED", startedAt: null, createdAt: minutesAgo(past) }, MAX_RUN_MS, now)).toBe(true);
    expect(isStaleHarvestRun({ status: "QUEUED", startedAt: null, createdAt: minutesAgo(1) }, MAX_RUN_MS, now)).toBe(false);
  });

  it("leaves finished runs alone", () => {
    for (const status of ["COMPLETED", "CANCELLED", "FAILED", "PARTIALLY_COMPLETED"]) {
      expect(isStaleHarvestRun({ status, startedAt: null, createdAt: minutesAgo(600) }, MAX_RUN_MS, now)).toBe(false);
    }
  });
});
