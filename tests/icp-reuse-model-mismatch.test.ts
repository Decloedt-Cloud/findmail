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

  it("fails instead of scanning when the stored vectors use another model", async () => {
    /* The container lost its Cloudflare variables while the catalog is BGE.
       Scanning here answers with a few keyword matches for a catalog of
       thousands — the result that looks like a strict classifier. */
    mocks.nearest.mockResolvedValue({ status: "model-mismatch", foreign: 12961 });

    await expect(reuseStoredCreators(input())).rejects.toBeInstanceOf(EmbeddingModelMismatchError);
    expect(mocks.findMany).not.toHaveBeenCalled();
    expect(mocks.select).not.toHaveBeenCalled();
  });

  it("keeps a readable message for the job screen and the count in the detail", async () => {
    mocks.nearest.mockResolvedValue({ status: "model-mismatch", foreign: 12961 });

    const error = await reuseStoredCreators(input()).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(EmbeddingModelMismatchError);
    const mismatch = error as EmbeddingModelMismatchError;
    expect(mismatch.message).toContain("Please try again later");
    expect(mismatch.message).not.toContain("12961");
    expect(mismatch.detail).toContain("12961");
  });

  it("lets a provider failure reach the job instead of turning it into a scan", async () => {
    mocks.embedText.mockRejectedValue(new EmbeddingProviderError("provider down", "HTTP 429"));

    await expect(reuseStoredCreators(input())).rejects.toBeInstanceOf(EmbeddingProviderError);
    expect(mocks.findMany).not.toHaveBeenCalled();
  });

  it("still falls back to the scan when pgvector itself is unavailable", async () => {
    /* An index problem is recoverable: rows are readable in SQL, so the scan is
       a real fallback and behaviour must not change for it. */
    mocks.nearest.mockResolvedValue({ status: "unavailable" });

    await reuseStoredCreators(input());
    expect(mocks.findMany).toHaveBeenCalledTimes(1);
  });
});
