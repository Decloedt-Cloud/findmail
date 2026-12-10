import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  findFirst: vi.fn(),
  findUnique: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  updateMany: vi.fn(),
  count: vi.fn(),
  enqueue: vi.fn(),
  removeQueued: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    processingJob: {
      findMany: mocks.findMany,
      findFirst: mocks.findFirst,
      findUnique: mocks.findUnique,
      create: mocks.create,
      update: mocks.update,
      updateMany: mocks.updateMany,
    },
    jobCandidate: { deleteMany: vi.fn(), count: mocks.count },
    creator: { findMany: vi.fn() },
    apiUsage: { aggregate: vi.fn() },
    appSetting: { findUnique: vi.fn() },
  },
}));

vi.mock("@/lib/jobs/queue", () => ({
  enqueueProcessingJob: mocks.enqueue,
  removeQueuedBullJob: mocks.removeQueued,
}));

import {
  findResumableHfIngest,
  keepsHfSample,
  queueHfIngest,
  resumeInterruptedIngest,
  runHfIngest,
} from "@/lib/jobs/hf-ingest";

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

describe("a run that stopped with work left", () => {
  const stoppedRow = {
    id: "job-stopped",
    bullJobId: "bull-stopped",
    payload: { hfIngest: true, target: 50_000, countries: ["FR"], sampled: true },
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps its sample, so the next tick continues the same list", async () => {
    /* Until this, any early stop — budget, rate-limit, network — cleared the
       sample. A 429 nine hours into a twelve-hour run threw away every channel
       it had not reached, and the next run re-sampled from scratch. */
    expect(keepsHfSample("PARTIALLY_COMPLETED")).toBe(true);
    expect(keepsHfSample("COMPLETED")).toBe(false);
    expect(keepsHfSample("CANCELLED")).toBe(false);
    expect(keepsHfSample("FAILED")).toBe(false);
  });

  it("finds it and reports how much is left to browse", async () => {
    mocks.findMany.mockResolvedValue([stoppedRow]);
    mocks.count.mockResolvedValue(39_545);

    await expect(findResumableHfIngest(50_000)).resolves.toEqual({
      id: "job-stopped",
      pending: 39_545,
      target: 50_000,
      bullJobId: "bull-stopped",
    });
  });

  it("skips a row whose sample was never written", async () => {
    /* A run killed during sampling has no list to continue; resuming it would
       browse nothing and report a finished run. */
    mocks.findMany.mockResolvedValue([
      { ...stoppedRow, payload: { hfIngest: true, target: 50_000, countries: ["FR"] } },
    ]);

    await expect(findResumableHfIngest(50_000)).resolves.toBeNull();
  });

  it("skips a row with nothing pending, so a finished sample is not resumed", async () => {
    mocks.findMany.mockResolvedValue([stoppedRow]);
    mocks.count.mockResolvedValue(0);

    await expect(findResumableHfIngest(50_000)).resolves.toBeNull();
  });

  it("starts a new run when the operator asked for a different size", async () => {
    /* Same size, continue; a different size means they changed their mind. The
       check must not read the stored row and ignore what was just typed. */
    mocks.findMany.mockResolvedValue([stoppedRow]);
    mocks.count.mockResolvedValue(39_545);

    await expect(findResumableHfIngest(300)).resolves.toBeNull();
  });

  it("continues whichever stopped run is newest when no size is given", async () => {
    mocks.findMany.mockResolvedValue([stoppedRow]);
    mocks.count.mockResolvedValue(12);

    const found = await findResumableHfIngest();

    expect(found?.id).toBe("job-stopped");
    expect(found?.pending).toBe(12);
  });

  it("starts a new run when the markets were changed", async () => {
    /* The sample carries the markets it was drawn for. Continuing it while the
       operator asked for other markets would silently ignore their choice. */
    mocks.findMany.mockResolvedValue([stoppedRow]);
    mocks.count.mockResolvedValue(39_545);

    await expect(findResumableHfIngest(50_000, ["DE"])).resolves.toBeNull();
    await expect(findResumableHfIngest(50_000, ["FR"])).resolves.not.toBeNull();
  });

  it("re-queues the stopped row instead of creating a second one", async () => {
    /* The scheduler and the card both go through `queueHfIngest`. If it kept
       creating a row, the sample the stop preserved would sit unused forever
       and every tick would draw a new one. */
    process.env.YOUTUBE_API_KEY = "test-key";
    mocks.findFirst.mockResolvedValue(null);
    mocks.findMany.mockImplementation(async ({ where }: { where?: { status?: unknown } }) =>
      where?.status === "PARTIALLY_COMPLETED" ? [stoppedRow] : [],
    );
    mocks.count.mockResolvedValue(39_545);
    mocks.update.mockResolvedValue({});
    mocks.enqueue.mockResolvedValue(undefined);
    mocks.removeQueued.mockResolvedValue(undefined);

    const jobId = await queueHfIngest({ target: 50_000 });

    expect(jobId).toBe("job-stopped");
    expect(mocks.create).not.toHaveBeenCalled();
    /* Back to QUEUED, clean: `markRunning` only accepts a row that is not
       already finished, and the card must show it as active again. */
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "job-stopped" },
        data: expect.objectContaining({ status: "QUEUED", errorSummary: null, completedAt: null }),
      }),
    );
    expect(mocks.enqueue).toHaveBeenCalledWith("job-stopped");
  });

  afterEach(() => {
    delete process.env.YOUTUBE_API_KEY;
  });
});
