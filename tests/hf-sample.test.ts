import { afterEach, describe, expect, it, vi } from "vitest";
import { sampleHfChannels } from "@/lib/hf/sample";

const CHANNEL_ID = "UCaaaaaaaaaaaaaaaaaaaaaa";

function page(rows: unknown[]) {
  return { ok: true, status: 200, json: async () => ({ rows }), headers: new Headers() };
}

function row(overrides: Record<string, unknown> = {}) {
  return {
    row: {
      channel_id: CHANNEL_ID,
      title: "A creator",
      description: "",
      country: "FR",
      external_urls: "[]",
      channel_links: "[]",
      subscriber_count: 50_000,
      video_count: 12,
      ...overrides,
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Hugging Face sampling", () => {
  it("stops before any page when the caller asks", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const result = await sampleHfChannels({ target: 10, maxPages: 3, gapMs: 0, shouldStop: () => true });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.channels).toHaveLength(0);
  });

  it("keeps an in-band channel and stops when the caller asks", async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      return page([row()]);
    });
    vi.stubGlobal("fetch", fetchMock);
    const result = await sampleHfChannels({
      target: 100,
      maxPages: 3,
      gapMs: 0,
      markets: ["FR"],
      shouldStop: () => calls >= 2,
    });
    expect(result.channels.map((channel) => channel.channelId)).toEqual([CHANNEL_ID]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("drops a row outside the subscriber band", async () => {
    const fetchMock = vi.fn(async () => page([row({ subscriber_count: 1_000 })]));
    vi.stubGlobal("fetch", fetchMock);
    const result = await sampleHfChannels({ target: 10, maxPages: 1, gapMs: 0, markets: ["FR"] });
    expect(result.channels).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops on the first page when Hugging Face says the dataset was renamed", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        error: "The dataset has been renamed. Please use the current dataset name.",
      }),
      headers: new Headers(),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await sampleHfChannels({ target: 10, maxPages: 5, gapMs: 0, markets: ["FR"] });
    expect(result.channels).toHaveLength(0);
    expect(result.fatal).toContain("renamed");
    /* One page, not five: a name that is gone is gone on every offset. */
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops on the first page when the dataset answers 404", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 404,
      json: async () => ({}),
      headers: new Headers(),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await sampleHfChannels({ target: 10, maxPages: 5, gapMs: 0, markets: ["FR"] });
    expect(result.fatal).toContain("HTTP 404");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
