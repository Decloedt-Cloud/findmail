import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BGE_EMBED_MODEL,
  EmbeddingProviderError,
  HASHED_EMBED_MODEL,
  channelEmbeddingText,
  embedTexts,
  hashedEmbedding,
  l2Normalize,
  preferredEmbedModel,
} from "@/lib/icp/embed";

describe("hashedEmbedding", () => {
  it("returns a stable unit vector", () => {
    const first = hashedEmbedding("veterinary clinics and patient records");
    const second = hashedEmbedding("veterinary clinics and patient records");
    expect(first).toHaveLength(768);
    expect(first).toEqual(second);
    const norm = Math.sqrt(first.reduce((sum, value) => sum + value * value, 0));
    expect(norm).toBeCloseTo(1, 5);
  });

  it("moves when the topic changes", () => {
    const clinic = hashedEmbedding("veterinary clinics and patient records");
    const games = hashedEmbedding("speedrun world records and game reviews");
    expect(clinic).not.toEqual(games);
  });
});

describe("channelEmbeddingText", () => {
  it("includes the channel audience profile", () => {
    const text = channelEmbeddingText({
      channelName: "Vet Clinic",
      description: "Records for vets",
      keywords: ["veterinary"],
      channelIcp: {
        name: "Clinic owners",
        description: "People who run a veterinary clinic",
        interests: ["patient records"],
        problems: [],
        goals: [],
        useCases: [],
        productCategories: [],
      },
    });
    expect(text).toContain("Vet Clinic");
    expect(text).toContain("Clinic owners");
    expect(text).toContain("patient records");
  });
});

describe("l2Normalize", () => {
  it("keeps a zero vector at zero", () => {
    expect(l2Normalize([0, 0, 0])).toEqual([0, 0, 0]);
  });
});

describe("embedTexts when the provider is configured", () => {
  const original = {
    account: process.env.CLOUDFLARE_ACCOUNT_ID,
    token: process.env.CLOUDFLARE_API_TOKEN,
  };

  afterEach(() => {
    process.env.CLOUDFLARE_ACCOUNT_ID = original.account;
    process.env.CLOUDFLARE_API_TOKEN = original.token;
    if (original.account === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID;
    if (original.token === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    vi.unstubAllGlobals();
  });

  function configure() {
    process.env.CLOUDFLARE_ACCOUNT_ID = "test-account";
    process.env.CLOUDFLARE_API_TOKEN = "test-token";
    expect(preferredEmbedModel()).toBe(BGE_EMBED_MODEL);
  }

  it("throws instead of writing a hash vector the catalog cannot be compared to", async () => {
    configure();
    /* The real failure: a 429 once the free daily neuron allocation is spent.
       A hash vector here is silently unsearchable (`catalogWhere` filters on
       `embeddingModel`), so the run falls back to a keyword scan and reports a
       low match count with no cause. It must fail instead. */
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response('{"errors":[{"code":4006}],"success":false}', { status: 429 })),
    );
    await expect(embedTexts(["artificial intelligence"])).rejects.toBeInstanceOf(EmbeddingProviderError);
  });

  it("keeps the provider's detail on the error, and human copy for the operator", async () => {
    configure();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response('{"errors":[{"message":"used up your daily free allocation"}]}', { status: 429 })),
    );
    const error = await embedTexts(["artificial intelligence"]).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(EmbeddingProviderError);
    const providerError = error as EmbeddingProviderError;
    expect(providerError.detail).toContain("429");
    expect(providerError.detail).toContain("daily free allocation");
    /* Both strings end up in a log line, never on a screen: the message names
       the effect, the detail carries the provider's own words. */
    expect(providerError.message).toContain("stored channels cannot be searched");
    expect(providerError.message).not.toContain("429");
  });

  it("accepts a healthy response", async () => {
    configure();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ result: { data: [new Array(768).fill(0.5)] }, success: true }), { status: 200 }),
      ),
    );
    const result = await embedTexts(["artificial intelligence"]);
    expect(result.model).toBe(BGE_EMBED_MODEL);
    expect(result.vectors[0]).toHaveLength(768);
  });

  it("answers from the local service without spending a Cloudflare request", async () => {
    configure();
    process.env.EMBEDDINGS_LOCAL_URL = "http://embeddings:3030";
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls.push(String(url));
        /* Same width as the stored column. `embedBatch` must accept it and keep
           the BGE model name, or every stored vector becomes incomparable. */
        return new Response(JSON.stringify({ model: BGE_EMBED_MODEL, vectors: [new Array(768).fill(0.25)] }), { status: 200 });
      }),
    );
    try {
      const result = await embedTexts(["artificial intelligence"]);
      expect(result.model).toBe(BGE_EMBED_MODEL);
      expect(result.vectors[0]).toHaveLength(768);
      /* The local service has no quota, so the normal path must not touch
         Cloudflare at all: a doomed 429 (or a 20 s stall) per text is the cost
         of getting this order wrong. */
      expect(calls.some((url) => url.includes("api.cloudflare.com"))).toBe(false);
      expect(calls.some((url) => url.endsWith("/embed"))).toBe(true);
    } finally {
      delete process.env.EMBEDDINGS_LOCAL_URL;
    }
  });

  it("falls back to Cloudflare when the local service is down", async () => {
    configure();
    process.env.EMBEDDINGS_LOCAL_URL = "http://embeddings:3030";
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls.push(String(url));
        if (String(url).includes("api.cloudflare.com")) {
          return new Response(JSON.stringify({ result: { data: [new Array(768).fill(0.5)] }, success: true }), { status: 200 });
        }
        return new Response('{"error":"model not loaded"}', { status: 503 });
      }),
    );
    try {
      const result = await embedTexts(["artificial intelligence"]);
      expect(result.model).toBe(BGE_EMBED_MODEL);
      expect(result.vectors[0]).toHaveLength(768);
      expect(calls.some((url) => url.endsWith("/embed"))).toBe(true);
      expect(calls.some((url) => url.includes("api.cloudflare.com"))).toBe(true);
    } finally {
      delete process.env.EMBEDDINGS_LOCAL_URL;
    }
  });

  it("still throws when neither provider answers", async () => {
    configure();
    process.env.EMBEDDINGS_LOCAL_URL = "http://embeddings:3030";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).includes("api.cloudflare.com")
          ? new Response('{"errors":[{"code":4006}],"success":false}', { status: 429 })
          : new Response('{"error":"model not loaded"}', { status: 503 }),
      ),
    );
    try {
      await expect(embedTexts(["artificial intelligence"])).rejects.toBeInstanceOf(EmbeddingProviderError);
    } finally {
      delete process.env.EMBEDDINGS_LOCAL_URL;
    }
  });
});

describe("embedTexts without a provider", () => {
  it("uses the hash model, which is the catalog's own model in that setup", async () => {
    const account = process.env.CLOUDFLARE_ACCOUNT_ID;
    const token = process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_API_TOKEN;
    try {
      const result = await embedTexts(["artificial intelligence"]);
      expect(result.model).toBe(HASHED_EMBED_MODEL);
    } finally {
      if (account !== undefined) process.env.CLOUDFLARE_ACCOUNT_ID = account;
      if (token !== undefined) process.env.CLOUDFLARE_API_TOKEN = token;
    }
  });
});
