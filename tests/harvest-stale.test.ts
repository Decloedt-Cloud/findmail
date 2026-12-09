import { describe, expect, it } from "vitest";
import {
  HARVEST_QUEUED_STALE_MS,
  HARVEST_STALE_GRACE_MS,
  HEARTBEAT_STALE_MS,
  isStaleByHeartbeat,
  isStaleHarvestRun,
} from "@/lib/jobs/harvest-stale";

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

describe("stale by heartbeat", () => {
  /* The bug this closes: a 5,000-channel ingest is allowed four and a half hours,
     so a worker killed one minute in left the row RUNNING — and every Start press
     and every cron tick refused with "already running" — for the rest of that
     budget. The heartbeat ignores the size of the run and asks whether anyone is
     still writing to the row. */
  it("closes a run whose row went quiet, whatever its budget", () => {
    const id = { status: "RUNNING", startedAt: minutesAgo(600), createdAt: minutesAgo(600) };
    expect(isStaleByHeartbeat({ ...id, updatedAt: minutesAgo(600) }, HEARTBEAT_STALE_MS, now)).toBe(true);
  });

  it("keeps a run that is still writing, however long it has been going", () => {
    /* A large target runs for hours and is healthy the whole time. */
    const row = { status: "RUNNING", startedAt: minutesAgo(600), createdAt: minutesAgo(600), updatedAt: minutesAgo(1) };
    expect(isStaleByHeartbeat(row, HEARTBEAT_STALE_MS, now)).toBe(false);
  });

  it("never closes a row inside the window just before it expires", () => {
    const inside = (HEARTBEAT_STALE_MS - 60_000) / 60_000;
    const row = { status: "RUNNING", startedAt: minutesAgo(10), createdAt: minutesAgo(10), updatedAt: minutesAgo(inside) };
    expect(isStaleByHeartbeat(row, HEARTBEAT_STALE_MS, now)).toBe(false);
  });

  it("outlasts the BullMQ lock, so its stalled retry can resume the sample", () => {
    /* The stall retry starts when the 10-minute lock expires. Recovery firing
       sooner would cancel the row and drop the sample the retry was about to
       continue. */
    expect(HEARTBEAT_STALE_MS).toBeGreaterThan(10 * 60 * 1000);
  });

  it("measures a queued row from its last write, not the day it was created", () => {
    /* An operator re-queueing an hours-old run by hand made the row look like a
       corpse to the very first poll: `createdAt` was two hours old. The enqueue
       stamps the row, so `updatedAt` is the honest clock. */
    const old = { status: "QUEUED", startedAt: null, createdAt: minutesAgo(120), updatedAt: minutesAgo(120) };
    expect(isStaleByHeartbeat(old, HEARTBEAT_STALE_MS, now)).toBe(true);

    const requeued = { ...old, updatedAt: minutesAgo(1) };
    expect(isStaleByHeartbeat(requeued, HEARTBEAT_STALE_MS, now)).toBe(false);
  });

  it("still closes a queued slice the worker never picked up", () => {
    const past = (HARVEST_QUEUED_STALE_MS + 60_000) / 60_000;
    const never = { status: "QUEUED", startedAt: null, createdAt: minutesAgo(past), updatedAt: minutesAgo(past) };
    expect(isStaleByHeartbeat(never, HEARTBEAT_STALE_MS, now)).toBe(true);
  });

  it("leaves finished runs alone", () => {
    for (const status of ["COMPLETED", "CANCELLED", "FAILED", "PARTIALLY_COMPLETED"]) {
      const row = { status, startedAt: null, createdAt: minutesAgo(600), updatedAt: minutesAgo(600) };
      expect(isStaleByHeartbeat(row, HEARTBEAT_STALE_MS, now)).toBe(false);
    }
  });
});
