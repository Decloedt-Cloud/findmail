import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  prisma: { processingJob: { update: vi.fn() } },
}));

vi.mock("@/lib/db", () => ({ prisma: db.prisma }));

import { updateProgress } from "@/lib/jobs/progress";

describe("updateProgress", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.prisma.processingJob.update.mockResolvedValue({});
  });

  it("writes the four counters with the progress, in one statement", async () => {
    // The job page polls this row: a counter left out here stays at zero until
    // the run ends, even while the records list is already moving.
    await updateProgress("j1", 5, 10, { imported: 3, failed: 1, duplicates: 1, noEmail: 2 });
    expect(db.prisma.processingJob.update).toHaveBeenCalledWith({
      where: { id: "j1" },
      data: {
        processedRecords: 5,
        totalRecords: 10,
        progress: 50,
        successCount: 3,
        failureCount: 1,
        duplicatesPrevented: 1,
        noEmailCount: 2,
      },
    });
  });

  it("leaves the counters alone when the caller has none", async () => {
    await updateProgress("j1", 5, 10);
    const data = db.prisma.processingJob.update.mock.calls[0]?.[0].data;
    expect(data).not.toHaveProperty("successCount");
    expect(data).not.toHaveProperty("noEmailCount");
  });
});
