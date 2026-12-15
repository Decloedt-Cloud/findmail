import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  update: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@/lib/db", () => ({
  prisma: { creator: { update: mocks.update } },
}));

vi.mock("@/lib/logger", () => ({ logger: mocks.logger }));

import { selectCreatorsForIcp } from "@/lib/icp/select-creators";
import type { DomainProfile } from "@/lib/icp/domain-types";

const domain: DomainProfile = {
  taxonomyVersion: 1,
  path: "fashion/apparel/general",
  label: "Fashion",
  evidence: ["fashion and apparel"],
  confidence: 0.92,
  model: "test-model",
  classifiedAt: "2026-12-01T00:00:00.000Z",
};

function candidate(index: number) {
  return {
    id: `c${index}`,
    channelName: `Channel ${index}`,
    description: `Channel description ${index}`,
    keywords: ["fashion"],
    channelIcp: null,
    channelDomain: null,
    recentPublicVideos: [],
  };
}

function reply(content: unknown) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { content: JSON.stringify(content) } }] }),
  } as unknown as Response;
}

describe("selectCreatorsForIcp candidate waves", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.update.mockResolvedValue({});
    process.env.DEEPSEEK_API_KEY = "test-key";
    global.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages: { content: string }[];
      };
      const user = JSON.parse(body.messages[1].content) as { channels: { id: string }[] };
      const decisions = user.channels.map((channel) => {
        const index = Number(channel.id.slice(1));
        return index >= 40
          ? {
            id: channel.id,
            path: "fashion/apparel/general",
            label: "Fashion",
            evidence: ["The channel is about fashion."],
            audienceFit: "strong",
            confidence: 0.94,
          }
          : {
            id: channel.id,
            path: "sports/general/general",
            label: "Sports",
            evidence: ["The channel is about sports."],
            audienceFit: "weak",
            confidence: 0.9,
          };
      });
      return reply({ decisions });
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    delete process.env.DEEPSEEK_API_KEY;
  });

  it("keeps reading candidate waves until the limit of matched channels is reached", async () => {
    const result = await selectCreatorsForIcp({
      brandName: "Brand",
      snapshot: {},
      searchQueries: ["fashion"],
      advertiserDomain: domain,
      candidates: Array.from({ length: 80 }, (_, index) => candidate(index)),
      limit: 20,
    });

    expect(result.creatorIds).toHaveLength(20);
    expect(result.creatorIds.every((id) => Number(id.slice(1)) >= 40)).toBe(true);
    expect(result.classifiedIds).toHaveLength(80);
    expect(result.gateFailed).toBe(false);
  });

  it("stops at the deadline instead of starting another wave", async () => {
    const result = await selectCreatorsForIcp({
      brandName: "Brand",
      snapshot: {},
      searchQueries: ["fashion"],
      advertiserDomain: domain,
      candidates: Array.from({ length: 80 }, (_, index) => candidate(index)),
      limit: 20,
      deadlineAt: Date.now() - 1,
    });

    expect(result.creatorIds).toEqual([]);
    expect(result.classifiedIds).toEqual([]);
  });
});
