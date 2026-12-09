import { describe, expect, it } from "vitest";
import type { YouTubeFetch } from "@/lib/youtube/client";
import { createInvidiousClient, invidiousDuration, invidiousInstance, invidiousPublishedAt } from "@/lib/youtube/invidious";

function jsonFetch(routes: Record<string, unknown>): YouTubeFetch {
  return async (url) => {
    const path = decodeURIComponent(new URL(url).pathname);
    const body = routes[path];
    if (!body) return { ok: false, status: 404, json: async () => ({ error: "missing" }) };
    return { ok: true, status: 200, json: async () => body };
  };
}

describe("invidious catalog", () => {
  it("accepts an instance origin and turns a length into an ISO duration", () => {
    expect(invidiousInstance("https://invidious.example/extra/")).toBe("https://invidious.example");
    expect(invidiousInstance("not a url")).toBeNull();
    expect(invidiousDuration(65)).toBe("PT1M5S");
    expect(invidiousPublishedAt(1_700_000_000)).toBe("2023-11-14T22:13:20.000Z");
  });

  it("reads a channel and its newest videos without inventing a country", async () => {
    const client = createInvidiousClient(
      "https://invidious.example",
      jsonFetch({
        "/api/v1/search": [
          {
            type: "channel",
            author: "Ada",
            authorId: "UCada",
            authorUrl: "https://www.youtube.com/@ada",
            subCount: 12000,
            description: "Public description hello@ada.test",
          },
        ],
        "/api/v1/channels/UCada": {
          author: "Ada",
          authorId: "UCada",
          authorUrl: "https://www.youtube.com/@ada",
          subCount: 12000,
          totalViews: 3400,
          description: "Public description",
          authorThumbnails: [{ url: "https://img.test/ada.jpg", width: 100 }],
        },
        "/api/v1/channels/UCada/videos": {
          videos: [
            {
              videoId: "vid1",
              title: "A public video",
              published: 1_700_000_000,
              viewCount: 80,
              lengthSeconds: 65,
              description: "Shown",
            },
          ],
        },
      }),
    );
    const page = await client.search({ query: "cars", type: "channel", maxResults: 10, regionCode: "US" });
    expect(page.items[0]?.channelId).toBe("UCada");
    const [channel] = await client.listChannels(["UCada"]);
    expect(channel?.country).toBeNull();
    expect(channel?.subscriberCount).toBe(12000);
    expect(channel?.customUrl).toBe("@ada");
    const uploads = await client.listUploads(channel!.uploadsPlaylistId!, 5);
    expect(uploads.map((item) => item.videoId)).toEqual(["vid1"]);
    const [video] = await client.listVideos(["vid1"]);
    expect(video?.duration).toBe("PT1M5S");
    expect(video?.viewCount).toBe(80);
  });

  it("times out a hung instance instead of waiting forever", async () => {
    const client = createInvidiousClient(
      "https://invidious.example",
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const error = new Error("The operation was aborted");
            error.name = "TimeoutError";
            reject(error);
          });
        }),
      [],
      { requestTimeoutMs: 20, readCountry: false },
    );
    await expect(client.listChannels(["UCada"])).rejects.toMatchObject({ code: "RETRYABLE" });
  });

  it("stops a channel read at the step deadline, not at its own timeout", async () => {
    /* The deadline used to be checked only between channels. One channel is
       several requests, each allowed its own timeout, so the last committed
       channel ran past the step — the catalog came back at 64.9 s against a 45 s
       budget. The client carries the step clock now, so the request in flight is
       cut at the deadline. */
    let requested = 0;
    const client = createInvidiousClient(
      "https://invidious.example",
      (_url, init) =>
        new Promise((_resolve, reject) => {
          requested += 1;
          init?.signal?.addEventListener("abort", () => {
            const error = new Error("The operation was aborted");
            error.name = "TimeoutError";
            reject(error);
          });
        }),
      [],
      { requestTimeoutMs: 15_000, readCountry: false },
    );
    client.setDeadline(Date.now() + 40);
    const started = Date.now();
    await expect(client.listChannels(["UCada"])).rejects.toMatchObject({ name: "ReadBudgetExhausted" });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(requested).toBe(1);
  });

  it("sends nothing once the deadline has passed", async () => {
    let requested = 0;
    const client = createInvidiousClient(
      "https://invidious.example",
      async () => {
        requested += 1;
        return { ok: true, status: 200, json: async () => ({ authorId: "UCada", author: "Ada" }) };
      },
      [],
      { readCountry: false },
    );
    client.setDeadline(Date.now() - 1);
    await expect(client.listChannels(["UCada"])).rejects.toMatchObject({ name: "ReadBudgetExhausted" });
    expect(requested).toBe(0);
    /* Back to unbounded: the same client serves the next phase. */
    client.setDeadline(null);
    await expect(client.listChannels(["UCada"])).resolves.toBeTruthy();
    expect(requested).toBe(1);
  });

  it("waits and retries when the instance answers 429", async () => {
    let calls = 0;
    const client = createInvidiousClient(
      "https://invidious.example",
      async (url) => {
        if (String(url).includes("youtube.com")) return { ok: false, status: 500, json: async () => ({}) };
        calls += 1;
        if (calls === 1) return { ok: false, status: 429, json: async () => ({ error: "Too many requests" }) };
        return { ok: true, status: 200, json: async () => ({ authorId: "UCada", author: "Ada" }) };
      },
      [0],
    );
    const channel = await client.channelForHandle("ada");
    expect(channel?.id).toBe("UCada");
    expect(calls).toBe(2);
  });

  it("reports the subscriber count on a channel search hit", async () => {
    const client = createInvidiousClient(
      "https://invidious.example",
      jsonFetch({
        "/api/v1/search": [
          { type: "channel", author: "Ada", authorId: "UCada", subCount: 12_000 },
          { type: "channel", author: "Hidden", authorId: "UChidden" },
        ],
      }),
      [],
      { readCountry: false },
    );
    const page = await client.search({ query: "cars", type: "channel", maxResults: 10 });
    expect(page.items[0]?.subscriberCount).toBe(12_000);
    // A channel that hides its count stays null, so the caller cannot filter it out.
    expect(page.items[1]?.subscriberCount).toBeNull();
  });

  it("does not replay a channel browse that answered 500", async () => {
    let calls = 0;
    const client = createInvidiousClient(
      "https://invidious.example",
      async () => {
        calls += 1;
        return { ok: false, status: 500, json: async () => ({ error: "Youtube API returned status code 500" }) };
      },
      [0, 0, 0],
      { readCountry: false },
    );
    await expect(client.listChannels(["UCgone"])).rejects.toMatchObject({ status: 500 });
    // A 500 is a refusal of that page, not a burst: one attempt, not four.
    expect(calls).toBe(1);
  });

  it("keeps only the comments the creator wrote, and skips an unmapped video", async () => {
    const requested: string[] = [];
    const client = createInvidiousClient(
      "https://invidious.example",
      async (url) => {
        const path = decodeURIComponent(new URL(url).pathname);
        requested.push(path);
        if (path === "/api/v1/channels/UCada/videos") {
          return {
            ok: true,
            status: 200,
            json: async () => ({ videos: [{ videoId: "vid1", title: "A public video", published: 1_700_000_000 }] }),
          };
        }
        if (path === "/api/v1/comments/vid1") {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              comments: [
                { author: "Viewer", authorId: "UCviewer", content: "Great video, hello from Paris" },
                { author: "Ada", authorId: "UCada", content: "Merci beaucoup, à bientôt !" },
                { author: "Ada", authorId: "UCada", content: "   " },
              ],
            }),
          };
        }
        return { ok: false, status: 404, json: async () => ({ error: "missing" }) };
      },
      [0],
      { readCountry: false },
    );
    await client.listUploads("iv:UCada", 5);
    expect(await client.listCommentTexts("vid1")).toEqual(["Merci beaucoup, à bientôt !"]);
    /* A video the client never saw has no author to compare against: no request. */
    const before = requested.length;
    expect(await client.listCommentTexts("unknown")).toEqual([]);
    expect(requested.length).toBe(before);
  });

  it("treats a disabled comment section as a missing signal, not a failure", async () => {
    const client = createInvidiousClient(
      "https://invidious.example",
      async (url) => {
        const path = decodeURIComponent(new URL(url).pathname);
        if (path === "/api/v1/channels/UCada/videos") {
          return { ok: true, status: 200, json: async () => ({ videos: [{ videoId: "vid1", title: "A public video" }] }) };
        }
        return { ok: false, status: 500, json: async () => ({ error: "Comments are disabled" }) };
      },
      [0],
      { readCountry: false },
    );
    await client.listUploads("iv:UCada", 5);
    expect(await client.listCommentTexts("vid1")).toEqual([]);
  });

  it("fetches the description the channel listing did not carry", async () => {
    /* The listing caches a row without a description, so `listVideos` answers
       from that cache. The per-video endpoint is the only place the description
       lives; the language read needs it when the titles name nothing. */
    const paths: string[] = [];
    const client = createInvidiousClient(
      "https://invidious.example",
      async (url) => {
        const path = decodeURIComponent(new URL(url).pathname);
        paths.push(path);
        if (path === "/api/v1/channels/UCada/videos") {
          return { ok: true, status: 200, json: async () => ({ videos: [{ videoId: "vid1", title: "Track 1" }] }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ videoId: "vid1", title: "Track 1", authorId: "UCada", description: "Musique française" }),
        };
      },
      [0],
      { readCountry: false },
    );
    await client.listUploads("iv:UCada", 5);
    const [cached] = await client.listVideos(["vid1"]);
    expect(cached?.description).toBe("");
    expect(paths).toEqual(["/api/v1/channels/UCada/videos"]);
    const detail = await client.readVideoDetail("vid1");
    expect(detail?.description).toBe("Musique française");
    expect(paths.at(-1)).toBe("/api/v1/videos/vid1");
  });

  it("counts an instance throttle apart from YouTube refusing the instance", async () => {
    /* The two limits have different owners. A 429/503 is the instance's own
       `rate_limit` and clears in seconds; a 5xx is YouTube refusing the instance,
       which no local retry fixes. The run needs to tell them apart. */
    let calls = 0;
    const client = createInvidiousClient(
      "https://invidious.example",
      async () => {
        calls += 1;
        // First browse throttled, then refused upstream, then a real answer.
        if (calls === 1) return { ok: false, status: 429, json: async () => ({ error: "Too many requests" }) };
        if (calls === 2) return { ok: false, status: 500, json: async () => ({ error: "This helps protect our community" }) };
        return {
          ok: true,
          status: 200,
          json: async () => ({ authorId: "UCada", author: "Ada", subCount: 12000 }),
        };
      },
      [0],
      { readCountry: false },
    );
    await client.listChannels(["UCada"]).catch(() => []);
    expect(client.rateLimitStats()).toEqual({ instanceThrottle: 1, upstreamRefused: 1 });
  });

  it("resolves a handle and a video to a channel", async () => {
    const client = createInvidiousClient(
      "https://invidious.example",
      jsonFetch({
        "/api/v1/channels/@ada": {
          author: "Ada",
          authorId: "UCada",
          authorUrl: "https://www.youtube.com/@ada",
          subCount: 12000,
          description: "Public description",
        },
        "/api/v1/videos/vid1": { videoId: "vid1", authorId: "UCada", title: "A public video" },
      }),
    );
    const channel = await client.channelForHandle("@ada");
    expect(channel?.id).toBe("UCada");
    expect(channel?.country).toBeNull();
    expect(await client.channelIdForVideo("vid1")).toBe("UCada");
    expect(await client.channelForHandle("missing")).toBeNull();
    expect(await client.channelIdForVideo("gone")).toBeNull();
  });
});
