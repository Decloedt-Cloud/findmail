import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  count: vi.fn(),
  embedText: vi.fn(),
  nearest: vi.fn(),
  storedDomain: vi.fn(),
  select: vi.fn(),
  loggerError: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    creator: { findMany: mocks.findMany },
    icpChannelMatch: { count: mocks.count, createMany: vi.fn() },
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
  return { ...actual, nearestStoredCreatorIds: mocks.nearest, storedDomainCreatorIds: mocks.storedDomain };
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
    mocks.storedDomain.mockResolvedValue([]);
    mocks.select.mockResolvedValue({ creatorIds: [], audits: [], classifiedIds: [] });
  });

  it("falls back to the stored taxonomy instead of the word-overlap scan", async () => {
    /* The provider is down, so no vector exists. `channelDomain` already holds
       the classifier's verdict for every channel it ever read: that is the
       honest answer, and it needs no paid API at all. */
    mocks.nearest.mockResolvedValue({ status: "model-mismatch", foreign: 12961 });
    mocks.storedDomain.mockResolvedValue(["c1", "c2"]);

    await reuseStoredCreators(input());

    expect(mocks.storedDomain).toHaveBeenCalledWith(
      expect.objectContaining({ advertiserPath: "technology/artificial-intelligence/general" }),
    );
    /* The taxonomy answered, so the word scan must not run: it would filter
       "AI tools" out of an "artificial intelligence" campaign. */
    const where = mocks.findMany.mock.calls[0][0].where;
    expect(where.id).toEqual({ in: ["c1", "c2"] });
    expect(where.OR).toBeUndefined();
  });

  it("sends the stored-domain candidates to the gate, not through a vocabulary filter", async () => {
    mocks.nearest.mockResolvedValue({ status: "model-mismatch", foreign: 12961 });
    mocks.storedDomain.mockResolvedValue(["c1"]);
    /* A channel whose text shares no long word with the advertiser domain. */
    mocks.findMany.mockResolvedValue([
      {
        id: "c1",
        channelName: "AI Tools Weekly",
        description: "Tools for creators",
        keywords: ["automation"],
        channelIcp: null,
        channelDomain: null,
        recentPublicVideos: [],
      },
    ]);

    await reuseStoredCreators(input());

    expect(mocks.select).toHaveBeenCalledTimes(1);
    const sent = (mocks.select.mock.calls[0][0] as { candidates: { id: string }[] }).candidates;
    expect(sent.map((candidate) => candidate.id)).toEqual(["c1"]);
  });

  it("logs the cause once, because the screen does not show it", async () => {
    mocks.nearest.mockResolvedValue({ status: "model-mismatch", foreign: 12961 });

    await reuseStoredCreators(input());

    expect(mocks.loggerError).toHaveBeenCalledWith(
      "icp catalog reuse skipped",
      expect.objectContaining({ brandIcpId: "brand-1", fallback: "domain" }),
    );
    const payload = mocks.loggerError.mock.calls[0][1] as Record<string, unknown>;
    expect(String(payload.reason)).toContain("12961");
  });

  it("keeps a provider failure from failing the run", async () => {
    mocks.embedText.mockRejectedValue(new EmbeddingProviderError("provider down", "HTTP 429"));

    await expect(reuseStoredCreators(input())).resolves.toBeDefined();

    const payload = mocks.loggerError.mock.calls[0][1] as Record<string, unknown>;
    expect(String(payload.reason)).toContain("429");
    expect(mocks.storedDomain).toHaveBeenCalledTimes(1);
  });

  it("still falls back to the scan when pgvector itself is unavailable", async () => {
    /* An index problem is recoverable: rows are readable in SQL, so the scan is
       a real fallback and behaviour must not change for it. */
    mocks.nearest.mockResolvedValue({ status: "unavailable" });

    await reuseStoredCreators(input());

    expect(mocks.storedDomain).not.toHaveBeenCalled();
    expect(mocks.findMany).toHaveBeenCalledTimes(1);
    expect(mocks.findMany.mock.calls[0][0].where.subscriberVisibility).toBe("PUBLIC");
  });

  it("reads the stored branch as well as the vector instead of choosing one", async () => {
    /* The production case: the embedding index returned a small pool and the
       151-channel classified branch was never read, because the domain question
       ran only when the vector path failed. The distance is a guess;
       `channelDomain` is the classifier's own verdict. So both run, the
       classified rows lead, and duplicates collapse. */
    mocks.embedText.mockResolvedValue({
      model: "@cf/baai/bge-base-en-v1.5",
      vector: new Array(768).fill(0.1),
    });
    mocks.nearest.mockResolvedValue({ status: "hits", ids: ["c9"], farthest: 0.42 });
    mocks.storedDomain.mockResolvedValue(["c1", "c2"]);
    const row = (id: string) => ({
      id,
      channelName: id,
      description: null,
      keywords: [],
      channelIcp: null,
      channelDomain: null,
      recentPublicVideos: [],
    });
    mocks.findMany
      .mockResolvedValueOnce([row("c9")])
      .mockResolvedValueOnce([row("c1"), row("c2")]);
    mocks.select.mockResolvedValue({ creatorIds: ["c1"], audits: [], classifiedIds: ["c1"] });

    await reuseStoredCreators(input());

    expect(mocks.storedDomain).toHaveBeenCalledTimes(1);
    const sent = (mocks.select.mock.calls[0][0] as { candidates: { id: string }[] }).candidates;
    expect(sent.map((candidate) => candidate.id)).toEqual(["c1", "c2", "c9"]);
  });

  it("drops a channel both paths returned, keeping the classified copy", async () => {
    mocks.embedText.mockResolvedValue({
      model: "@cf/baai/bge-base-en-v1.5",
      vector: new Array(768).fill(0.1),
    });
    mocks.nearest.mockResolvedValue({ status: "hits", ids: ["c1", "c9"], farthest: 0.42 });
    mocks.storedDomain.mockResolvedValue(["c1"]);
    const row = (id: string) => ({
      id,
      channelName: id,
      description: null,
      keywords: [],
      channelIcp: null,
      channelDomain: null,
      recentPublicVideos: [],
    });
    mocks.findMany
      .mockResolvedValueOnce([row("c1"), row("c9")])
      .mockResolvedValueOnce([row("c1")]);
    mocks.select.mockResolvedValue({ creatorIds: [], audits: [], classifiedIds: [] });

    await reuseStoredCreators(input());

    const sent = (mocks.select.mock.calls[0][0] as { candidates: { id: string }[] }).candidates;
    expect(sent.map((candidate) => candidate.id)).toEqual(["c1", "c9"]);
  });

  it("still reads the stored branch when the vector index has no neighbour", async () => {
    /* `status: "none"` used to leave the run with no candidate at all: the scan is
       skipped for a comparable catalog, and the domain branch was never asked. */
    mocks.embedText.mockResolvedValue({
      model: "@cf/baai/bge-base-en-v1.5",
      vector: new Array(768).fill(0.1),
    });
    mocks.nearest.mockResolvedValue({ status: "none" });
    mocks.storedDomain.mockResolvedValue(["c1"]);
    mocks.findMany.mockResolvedValue([
      {
        id: "c1",
        channelName: "Classified channel",
        description: null,
        keywords: [],
        channelIcp: null,
        channelDomain: null,
        recentPublicVideos: [],
      },
    ]);
    mocks.select.mockResolvedValue({ creatorIds: ["c1"], audits: [], classifiedIds: ["c1"] });

    await reuseStoredCreators(input());

    expect(mocks.storedDomain).toHaveBeenCalledTimes(1);
    const sent = (mocks.select.mock.calls[0][0] as { candidates: { id: string }[] }).candidates;
    expect(sent.map((candidate) => candidate.id)).toEqual(["c1"]);
  });
});
