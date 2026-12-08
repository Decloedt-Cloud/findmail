import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  count: vi.fn(),
  embedText: vi.fn(),
  nearest: vi.fn(),
  select: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    creator: { findMany: mocks.findMany },
    icpChannelMatch: { count: mocks.count },
  },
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

import {
  EmbeddingModelMismatchError,
  EmbeddingProviderError,
} from "@/lib/icp/embed";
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

  it("skips the stage and reports why, instead of scanning stored channels", async () => {
    /* The container lost its Cloudflare variables while the catalog is BGE.
       Scanning here answers with a few keyword matches for a catalog of
       thousands — the result that looks like a strict classifier. The live
       search is the honest path, and the caller is told the stage was skipped. */
    mocks.nearest.mockResolvedValue({ status: "model-mismatch", foreign: 12961 });

    const result = await reuseStoredCreators(input());

    expect(result.unavailable).toContain("We couldn't search the stored channels");
    expect(result.eligible).toBe(0);
    expect(mocks.findMany).not.toHaveBeenCalled();
    expect(mocks.select).not.toHaveBeenCalled();
  });

  it("keeps the technical cause out of the message and in the logs only", async () => {
    mocks.nearest.mockResolvedValue({ status: "model-mismatch", foreign: 12961 });

    const result = await reuseStoredCreators(input());

    expect(result.unavailable).not.toContain("12961");
    expect(result.unavailable).not.toContain("vector");
  });

  it("degrades on a provider failure without failing the run", async () => {
    mocks.embedText.mockRejectedValue(new EmbeddingProviderError("provider down", "HTTP 429"));

    const result = await reuseStoredCreators(input());

    expect(result.unavailable).toContain("We couldn't search the stored channels");
    expect(mocks.findMany).not.toHaveBeenCalled();
  });

  it("still falls back to the scan when pgvector itself is unavailable", async () => {
    /* An index problem is recoverable: rows are readable in SQL, so the scan is
       a real fallback and behaviour must not change for it. */
    mocks.nearest.mockResolvedValue({ status: "unavailable" });

    const result = await reuseStoredCreators(input());

    expect(result.unavailable).toBeUndefined();
    expect(mocks.findMany).toHaveBeenCalledTimes(1);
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

    const result = await reuseStoredCreators(input());

    expect(result.unavailable).toBeUndefined();
    expect(mocks.select).toHaveBeenCalledTimes(1);
  });
});

describe("EmbeddingModelMismatchError", () => {
  it("separates the user-facing message from the operator detail", () => {
    const error = new EmbeddingModelMismatchError("We couldn't search the stored channels.", "12961 vectors differ");
    expect(error.message).toBe("We couldn't search the stored channels.");
    expect(error.detail).toContain("12961");
  });
});
