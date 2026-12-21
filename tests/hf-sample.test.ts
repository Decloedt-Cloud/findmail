import { afterEach, describe, expect, it, vi } from "vitest";
import { checkHfDataset, sampleHfChannels } from "@/lib/hf/sample";

const CHANNEL_ID = "UCaaaaaaaaaaaaaaaaaaaaaa";

const SPLITS_OK = {
  ok: true,
  status: 200,
  json: async () => ({
    splits: [{ dataset: "x", config: "boinko-youtube-channel-0.0.2", split: "train" }],
  }),
  headers: new Headers(),
};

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

/** Routes the preflight (/splits) to `splits`, and every other call (/rows) to `rows`. */
function routedFetch(rows: () => unknown, splits: () => unknown = () => SPLITS_OK) {
  return vi.fn(async (input: unknown) => {
    const href = String(input);
    return href.includes("/splits") ? splits() : rows();
  });
}

function rowCalls(fetchMock: ReturnType<typeof vi.fn>) {
  return fetchMock.mock.calls.filter(([input]) => String(input).includes("/rows")).length;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Hugging Face sampling", () => {
  it("stops before any page when the caller asks", async () => {
    const fetchMock = routedFetch(() => page([]));
    vi.stubGlobal("fetch", fetchMock);
    const result = await sampleHfChannels({ target: 10, maxPages: 3, gapMs: 0, shouldStop: () => true });
    expect(rowCalls(fetchMock)).toBe(0);
    expect(result.channels).toHaveLength(0);
  });

  it("keeps an in-band channel and stops when the caller asks", async () => {
    let rowsCalls = 0;
    const fetchMock = routedFetch(() => {
      rowsCalls += 1;
      return page([row()]);
    });
    vi.stubGlobal("fetch", fetchMock);
    const result = await sampleHfChannels({
      target: 100,
      maxPages: 3,
      gapMs: 0,
      markets: ["FR"],
      shouldStop: () => rowsCalls >= 2,
    });
    expect(result.channels.map((channel) => channel.channelId)).toEqual([CHANNEL_ID]);
    expect(rowCalls(fetchMock)).toBe(2);
  });

  it("drops a row outside the subscriber band", async () => {
    const fetchMock = routedFetch(() => page([row({ subscriber_count: 1_000 })]));
    vi.stubGlobal("fetch", fetchMock);
    const result = await sampleHfChannels({ target: 10, maxPages: 1, gapMs: 0, markets: ["FR"] });
    expect(result.channels).toHaveLength(0);
    expect(rowCalls(fetchMock)).toBe(1);
  });

  it("stops on the first page when Hugging Face says the dataset was renamed", async () => {
    const fetchMock = routedFetch(() => ({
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
    expect(rowCalls(fetchMock)).toBe(1);
  });

  it("stops on the first page when the dataset answers 404", async () => {
    const fetchMock = routedFetch(() => ({
      ok: false,
      status: 404,
      json: async () => ({}),
      headers: new Headers(),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await sampleHfChannels({ target: 10, maxPages: 5, gapMs: 0, markets: ["FR"] });
    expect(result.fatal).toContain("HTTP 404");
    expect(rowCalls(fetchMock)).toBe(1);
  });
});

describe("Hugging Face preflight", () => {
  it("refuses to start with a clear message when the dataset was renamed, reading no page", async () => {
    const fetchMock = routedFetch(
      () => page([row()]),
      () => ({
        ok: false,
        status: 404,
        json: async () => ({ error: "The dataset has been renamed. Please use the current dataset name." }),
        headers: new Headers(),
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await sampleHfChannels({ target: 10, maxPages: 5, gapMs: 0, markets: ["FR"] });
    expect(result.fatal).toContain("HF_DATASET");
    expect(result.fatal).toContain("renommé");
    expect(result.pages).toBe(0);
    expect(rowCalls(fetchMock)).toBe(0);
  });

  it("refuses when the configured config/split no longer exists", async () => {
    vi.stubGlobal(
      "fetch",
      routedFetch(
        () => page([]),
        () => ({ ok: true, status: 200, json: async () => ({ splits: [] }), headers: new Headers() }),
      ),
    );
    expect(await checkHfDataset()).toContain("split");
  });

  it("lets the run start when the dataset and split exist", async () => {
    vi.stubGlobal("fetch", routedFetch(() => page([])));
    expect(await checkHfDataset()).toBeNull();
  });

  it("does not block on a transient answer (rate limit)", async () => {
    vi.stubGlobal(
      "fetch",
      routedFetch(
        () => page([]),
        () => ({ ok: false, status: 429, json: async () => ({}), headers: new Headers() }),
      ),
    );
    expect(await checkHfDataset()).toBeNull();
  });

  it("explains a missing or rejected token instead of starting", async () => {
    vi.stubGlobal(
      "fetch",
      routedFetch(
        () => page([]),
        () => ({ ok: false, status: 403, json: async () => ({}), headers: new Headers() }),
      ),
    );
    expect(await checkHfDataset()).toContain("HF_TOKEN");
  });
});
