import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  updateMany: vi.fn(),
  clearCandidates: vi.fn(),
  failIcp: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    processingJob: { findUnique: mocks.findUnique, updateMany: mocks.updateMany },
  },
}));

vi.mock("@/lib/jobs/hf-candidates", () => ({ clearHfCandidates: mocks.clearCandidates }));
vi.mock("@/lib/icp/fail", () => ({ failIcpMatchForJob: mocks.failIcp }));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { recordJobFailure } from "@/lib/jobs/failure";

const failure = (over: Partial<Parameters<typeof recordJobFailure>[0]> = {}) => ({
  processingJobId: "job-1",
  bullJobId: "bull-new",
  attemptsMade: 1,
  maxAttempts: 1,
  ...over,
});

describe("recording a job failure", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findUnique.mockResolvedValue({ id: "job-1", type: "INGEST_HF_CHANNELS", bullJobId: "bull-new" });
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.clearCandidates.mockResolvedValue(undefined);
    mocks.failIcp.mockResolvedValue(undefined);
  });

  it("closes the row when the execution that failed owns it", async () => {
    expect(await recordJobFailure(failure(), "quota exhausted")).toBe("failed");

    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { id: "job-1", status: { in: ["QUEUED", "RUNNING"] } },
      data: expect.objectContaining({ status: "FAILED", errorSummary: "quota exhausted" }),
    });
  });

  it("ignores a failure from an execution the row has moved past", async () => {
    /* The case that reported a healthy run as failed: a redeploy killed the
       worker, the boot re-queued the row under a new id, and ten minutes later
       BullMQ failed the *old* locked job with "job stalled more than allowable
       limit". That message is about a ghost, not about the run. */
    mocks.findUnique.mockResolvedValue({ id: "job-1", type: "INGEST_HF_CHANNELS", bullJobId: "bull-new" });

    expect(await recordJobFailure(failure({ bullJobId: "bull-old" }), "job stalled more than allowable limit")).toBe(
      "superseded",
    );
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.clearCandidates).not.toHaveBeenCalled();
    expect(mocks.failIcp).not.toHaveBeenCalled();
  });

  it("keeps the sample when a superseded execution dies, so the run can resume", async () => {
    await recordJobFailure(failure({ bullJobId: "bull-old" }), "job stalled more than allowable limit");

    expect(mocks.clearCandidates).not.toHaveBeenCalled();
  });

  it("drops the sample of an ingest that really failed", async () => {
    /* Nothing resumes a failed run, and a 50,000-row sample would sit in the
       table for good. */
    await recordJobFailure(failure(), "job stalled more than allowable limit");

    expect(mocks.clearCandidates).toHaveBeenCalledWith("job-1");
  });

  it("leaves another job type's sample alone", async () => {
    mocks.findUnique.mockResolvedValue({ id: "job-1", type: "MATCH_ICP_CHANNELS", bullJobId: "bull-new" });

    await recordJobFailure(failure(), "failed");

    expect(mocks.clearCandidates).not.toHaveBeenCalled();
  });

  it("closes the advertiser's match profile alongside its job", async () => {
    await recordJobFailure(failure(), "the source is rate-limiting");

    expect(mocks.failIcp).toHaveBeenCalledWith("job-1", "the source is rate-limiting");
  });

  it("only counts an attempt for a job that still has retries left", async () => {
    expect(await recordJobFailure(failure({ attemptsMade: 1, maxAttempts: 3 }), "transient")).toBe("retry");

    expect(mocks.updateMany).toHaveBeenCalledWith({ where: { id: "job-1" }, data: { retryCount: 1 } });
    expect(mocks.failIcp).not.toHaveBeenCalled();
  });

  it("does nothing for a row that no longer exists", async () => {
    mocks.findUnique.mockResolvedValue(null);

    expect(await recordJobFailure(failure(), "failed")).toBe("superseded");
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });
});
