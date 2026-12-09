import { describe, expect, it } from "vitest";

import { channelIcpWaitingWhere, CHANNEL_ICP_RETRY_DAYS } from "@/lib/icp/icp-hold";

describe("channelIcpWaitingWhere", () => {
  it("admits a channel that was never held", () => {
    const where = channelIcpWaitingWhere(new Date("2026-12-09T12:00:00Z"), 7);
    expect(where).toEqual({
      OR: [
        { channelIcpHeldAt: null },
        { channelIcpHeldAt: { lt: new Date("2026-12-02T12:00:00Z") } },
      ],
    });
  });

  it("excludes a channel held inside the window", () => {
    /* A row parked because the model did not answer must not take the front of the
       next run's budget. */
    const now = new Date("2026-12-09T12:00:00Z");
    const cutoff = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const clause = (channelIcpWaitingWhere(now, 7).OR as Array<{ channelIcpHeldAt: { lt: Date } | null }>)[1];
    expect(clause.channelIcpHeldAt).toEqual({ lt: cutoff });
  });

  it("reads a zero window as 'retry immediately'", () => {
    const now = new Date("2026-12-09T12:00:00Z");
    const clause = (channelIcpWaitingWhere(now, 0).OR as Array<{ channelIcpHeldAt: { lt: Date } | null }>)[1];
    expect(clause.channelIcpHeldAt).toEqual({ lt: now });
  });

  it("defaults to a week, and never a negative window", () => {
    expect(CHANNEL_ICP_RETRY_DAYS).toBeGreaterThanOrEqual(0);
    const now = new Date("2026-12-09T12:00:00Z");
    const negative = (channelIcpWaitingWhere(now, -5).OR as Array<{ channelIcpHeldAt: { lt: Date } | null }>)[1];
    expect(negative.channelIcpHeldAt).toEqual({ lt: now });
  });
});
