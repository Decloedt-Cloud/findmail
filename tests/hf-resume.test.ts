import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  findUnique: vi.fn(),
  update: vi.fn(),
  updateMany: vi.fn(),
  enqueue: vi.fn(),
  removeQueued: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    processingJob: {
      findMany: mocks.findMany,
      findUnique: mocks.findUnique,
      update: mocks.update,
      updateMany: mocks.updateMany,
    },
    jobCandidate: { deleteMany: vi.fn(), count: vi.fn() },
    creator: { findMany: vi.fn() },
    apiUsage: { aggregate: vi.fn() },
    appSetting: { findUnique: vi.fn() },
  },
}));

vi.mock("@/lib/jobs/queue", () => ({
  enqueueProcessingJob: mocks.enqueue,
  removeQueuedBullJob: mocks.removeQueued,
}));

import { resumeInterruptedIngest, runHfIngest } from "@/lib/jobs/hf-ingest";

describe("resuming an interrupted ingest", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.enqueue.mockResolvedValue(undefined);
    mocks.removeQueued.mockResolvedValue(undefined);
  });

  it("re-queues the row a deploy killed instead of waiting out the BullMQ lock", async () => {
    /* The lock is 10 minutes long and nothing renews it. Waiting for it is the
       silence the operator sees as "stuck"; the sample is already on disk, so
       the boot re-queues the row and starts where it stopped. */
    mocks.findMany.mockResolvedValue([{ id: "job-1", bullJobId: "bull-old" }]);

    const resumed = await resumeInterruptedIngest();

    expect(resumed).toBe(1);
    expect(mocks.enqueue).toHaveBeenCalledWith("job-1");
  });

  it("drops a waiting copy first, so the queue never holds two runs of one row", async () => {
    mocks.findMany.mockResolvedValue([{ id: "job-1", bullJobId: "bull-waiting" }]);

    await resumeInterruptedIngest();

    expect(mocks.removeQueued).toHaveBeenCalledWith("bull-waiting");
    /* Removal happens before the enqueue, never after: the queue must not be
       empty of this run even for an instant. */
    expect(mocks.removeQueued.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.enqueue.mock.invocationCallOrder[0],
    );
  });

  it("keeps resuming the other rows when one cannot be queued", async () => {
    mocks.findMany.mockResolvedValue([
      { id: "job-1", bullJobId: "bull-old" },
      { id: "job-2", bullJobId: null },
    ]);
    mocks.enqueue.mockRejectedValueOnce(new Error("REDIS_URL is not configured"));

    const resumed = await resumeInterruptedIngest();

    expect(resumed).toBe(1);
    expect(mocks.enqueue).toHaveBeenCalledTimes(2);
  });

  it("does nothing when no ingest was open", async () => {
    mocks.findMany.mockResolvedValue([]);

    expect(await resumeInterruptedIngest()).toBe(0);
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });
});

describe("one execution per run", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("leaves a run that a later execution has taken over", async () => {
    /* The stalled retry arrives after the boot resume already owns the row. It
       must not browse the same channels a second time. */
    mocks.findUnique.mockResolvedValue({ id: "job-1", bullJobId: "bull-new", payload: {} });

    await runHfIngest("job-1", "bull-old");

    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("runs when it is the execution the row points at", async () => {
    /* The identity check is an equality on `bullJobId`, so the owner must not be
       refused along with the late arrival. */
    mocks.findUnique.mockResolvedValue({ id: "job-1", bullJobId: "bull-owner", status: "RUNNING", payload: {} });
    mocks.update.mockResolvedValue({});

    await expect(runHfIngest("job-1", "bull-owner")).rejects.toThrow();

    /* It got past the guard: `markRunning` wrote the running state. */
    expect(mocks.update).toHaveBeenCalled();
  });
});
