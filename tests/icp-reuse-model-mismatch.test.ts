import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  count: vi.fn(),
  embedText: vi.fn(),
  nearest: vi.fn(),
  select: vi.fn(),
  loggerError: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    creator: { findMany: mocks.findMany },
    icpChannelMatch: { count: mocks.count },
  },
}));

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: mocks.loggerError },
}));

vi.mock("@/lib/icp/embed", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/icp/embed")>();
  return { ...actual, embedText: mocks.embedText };
});

vi.mock("@/lib/icp/vector-search", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/icp/vector-search")>();
  return { ...actual, nearestStoredCreatorIds: mocks.nearest };
});

vi.mock("@/lib/icp/select-creators", () => ({ selectCreatorsForIcp: mocks.select }));

import { EmbeddingProviderError } from "@/lib/icp/embed";
import { reuseStoredCreators } from "@/lib/icp/reuse";
import type { DomainProfile } from "@/lib/icp/domain-types";

const domain: DomainProfile = {
  taxonomyVersion: 1,
  path: "technology/artificial-intelligence/general",
  label: "Technology / Artificial Intelligence",
  evidence: ["ai tools", "machine learning"],
  confidence: 0.92,
  model: "test-model",
  classifiedAt: "2026-12-01T00:00:00.000Z",
};

function input() {
  return {
    brandIcpId: "brand-1",
    brandName: "Mimikflow",
    snapshot: {},
    searchQueries: ["artificial intelligence"],
    advertiserDomain: domain,
    /** A real target: the point is that the run had work to do. */
    limit: 20,
  };
}

describe("reuseStoredCreators when the catalog cannot be compared", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.embedText.mockResolvedValue({ model: "findmail-hash-v1", vector: new Array(768).fill(0.1) });
    mocks.findMany.mockResolvedValue([]);
    mocks.count.mockResolvedValue(0);
  });

  it("contributes nothing and leaves the work to the live search, without scanning", async () => {
    /* The container lost its Cloudflare variables while the catalog is BGE.
       The keyword scan would pick channels on shared words rather than
       meaning, so this stage steps aside instead of guessing. */
    mocks.nearest.mockResolvedValue({ status: "model-mismatch", foreign: 12961 });

    const result = await reuseStoredCreators(input());

    expect(result.eligible).toBe(0);
    expect(mocks.findMany).not.toHaveBeenCalled();
    expect(mocks.select).not.toHaveBeenCalled();
  });

  it("logs the cause once, because the screen does not show it", async () => {
    mocks.nearest.mockResolvedValue({ status: "model-mismatch", foreign: 12961 });

    await reuseStoredCreators(input());

    expect(mocks.loggerError).toHaveBeenCalledWith(
      "icp catalog reuse skipped",
      expect.objectContaining({ brandIcpId: "brand-1" }),
    );
    const payload = mocks.loggerError.mock.calls[0][1] as Record<string, unknown>;
    expect(String(payload.reason)).toContain("12961");
  });

  it("keeps a provider failure from failing the run", async () => {
    mocks.embedText.mockRejectedValue(new EmbeddingProviderError("provider down", "HTTP 429"));

    const result = await reuseStoredCreators(input());

    expect(result.eligible).toBe(0);
    expect(mocks.findMany).not.toHaveBeenCalled();
    const payload = mocks.loggerError.mock.calls[0][1] as Record<string, unknown>;
    expect(String(payload.reason)).toContain("429");
  });

  it("still falls back to the scan when pgvector itself is unavailable", async () => {
    /* An index problem is recoverable: rows are readable in SQL, so the scan is
       a real fallback and behaviour must not change for it. */
    mocks.nearest.mockResolvedValue({ status: "unavailable" });

    await reuseStoredCreators(input());

    expect(mocks.findMany).toHaveBeenCalledTimes(1);
    expect(mocks.loggerError).not.toHaveBeenCalled();
  });

  it("uses the vector path when the catalog is comparable", async () => {
    mocks.embedText.mockResolvedValue({
      model: "@cf/baai/bge-base-en-v1.5",
      vector: new Array(768).fill(0.1),
    });
    mocks.nearest.mockResolvedValue({ status: "hits", ids: ["c1"], farthest: 0.42 });
    mocks.findMany.mockResolvedValue([
      { id: "c1", channelName: "AI Weekly", description: null, keywords: [], channelIcp: null, channelDomain: null, recentPublicVideos: [] },
    ]);
    mocks.select.mockResolvedValue({ creatorIds: ["c1"], audits: [], classifiedIds: ["c1"] });

    await reuseStoredCreators(input());

    expect(mocks.select).toHaveBeenCalledTimes(1);
  });
});
