import { afterEach, describe, expect, it, vi } from "vitest";
import type { YouTubeFetch, YouTubeVideoDetails } from "@/lib/youtube/client";
import {
  aspectProbeEnabled,
  classifyPublishFormat,
  selectRecentPublicVideosWithFormat,
} from "@/lib/youtube/publish-format";
import { SHORTS_MAX_SECONDS, selectRecentPublicVideos } from "@/lib/youtube/metrics";
import {
  aspectOf,
  clearVideoAspectCache,
  jpegSize,
  readVideoAspect,
} from "@/lib/youtube/video-aspect";

/** A JPEG carrying only the start-of-frame header the probe reads. */
function jpeg(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(20);
  bytes.set([0xff, 0xd8], 0); // SOI
  bytes.set([0xff, 0xc0], 2); // SOF0
  bytes[4] = 0x00;
  bytes[5] = 0x11; // segment length
  bytes[6] = 0x08; // precision
  bytes[7] = (height >> 8) & 0xff;
  bytes[8] = height & 0xff;
  bytes[9] = (width >> 8) & 0xff;
  bytes[10] = width & 0xff;
  bytes[11] = 0x03; // components
  return bytes;
}

/** The response shape `YouTubeFetch` resolves to, so the mocks below infer it. */
type FetchedResponse = Awaited<ReturnType<YouTubeFetch>>;

function image(bytes: Uint8Array): FetchedResponse {
  // A fresh ArrayBuffer: `bytes.buffer` is ArrayBufferLike, i.e. also possibly
  // SharedArrayBuffer, which `arrayBuffer()` does not allow.
  const view = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(view).set(bytes);
  return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => view };
}

function missing(): FetchedResponse {
  return { ok: false, status: 404, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
}

function video(partial: Partial<YouTubeVideoDetails> & Pick<YouTubeVideoDetails, "id">): YouTubeVideoDetails {
  return {
    title: partial.id,
    description: "",
    publishedAt: "2026-01-01T00:00:00Z",
    viewCount: 10,
    privacyStatus: "public",
    liveBroadcastContent: "none",
    ...partial,
  };
}

afterEach(() => {
  clearVideoAspectCache();
  vi.unstubAllEnvs();
});

describe("thumbnail aspect", () => {
  it("reads width and height from the start-of-frame header", () => {
    expect(jpegSize(jpeg(1080, 1920))).toEqual({ width: 1080, height: 1920 });
    expect(jpegSize(jpeg(1920, 1080))).toEqual({ width: 1920, height: 1080 });
    expect(jpegSize(new Uint8Array([0, 1, 2]))).toBeNull();
    expect(jpegSize(new Uint8Array([]))).toBeNull();
  });

  it("keeps a square frame on the Shorts side of the line", () => {
    expect(aspectOf({ width: 1080, height: 1920 })).toBe("vertical");
    expect(aspectOf({ width: 1080, height: 1080 })).toBe("square");
    expect(aspectOf({ width: 1020, height: 1000 })).toBe("square");
    expect(aspectOf({ width: 1080, height: 1000 })).toBe("landscape");
    expect(aspectOf({ width: 1920, height: 1080 })).toBe("landscape");
  });

  it("prefers oar2, falls back to oardefault, and gives up quietly", async () => {
    const vertical = jpeg(1080, 1920);
    const okVertical: YouTubeFetch = vi.fn(async () => image(vertical));
    await expect(readVideoAspect("K1hX54cdhA8", okVertical)).resolves.toBe("vertical");

    // oar2 missing on a fresh upload; oardefault still carries the real frame.
    const fallback: YouTubeFetch = vi.fn(async (url) => (url.includes("oar2") ? missing() : image(jpeg(720, 1280))));
    await expect(readVideoAspect("0PFOp-3L1mE", fallback)).resolves.toBe("vertical");

    const none: YouTubeFetch = vi.fn(async () => missing());
    await expect(readVideoAspect("6C-xmYnZ_Rc", none)).resolves.toBeNull();

    const boom: YouTubeFetch = vi.fn(async () => {
      throw new Error("network down");
    });
    await expect(readVideoAspect("dQw4w9WgXcQ", boom)).resolves.toBeNull();
  });

  it("answers a repeated video from the cache", async () => {
    const fetchImpl: YouTubeFetch = vi.fn(async () => image(jpeg(1080, 1920)));
    await readVideoAspect("K1hX54cdhA8", fetchImpl);
    await readVideoAspect("K1hX54cdhA8", fetchImpl);
    expect(vi.mocked(fetchImpl).mock.calls.length).toBe(1);
  });
});

describe("publish format classification", () => {
  it("needs both the duration and the frame to call something a Short", () => {
    expect(classifyPublishFormat(45, "vertical")).toBe("short");
    expect(classifyPublishFormat(170, "square")).toBe("short");

    // Under three minutes but shot in landscape: a regular upload.
    expect(classifyPublishFormat(120, "landscape")).toBe("long");
    // Over three minutes even when vertical: YouTube does not take it as a Short.
    expect(classifyPublishFormat(SHORTS_MAX_SECONDS + 1, "vertical")).toBe("long");

    // No frame read: the duration alone still decides.
    expect(classifyPublishFormat(30, null)).toBe("short");
    expect(classifyPublishFormat(SHORTS_MAX_SECONDS + 1, null)).toBe("long");
    // No duration: nothing to say.
    expect(classifyPublishFormat(null, "vertical")).toBeNull();
  });

  it("stays off in tests and honours the environment flag", () => {
    expect(aspectProbeEnabled()).toBe(false);

    vi.stubEnv("NODE_ENV", "production");
    expect(aspectProbeEnabled()).toBe(true);
    vi.stubEnv("SHORTS_ASPECT_PROBE", "0");
    expect(aspectProbeEnabled()).toBe(false);
    vi.stubEnv("SHORTS_ASPECT_PROBE", "off");
    expect(aspectProbeEnabled()).toBe(false);
    vi.stubEnv("SHORTS_ASPECT_PROBE", "1");
    expect(aspectProbeEnabled()).toBe(true);
  });
});

describe("selectRecentPublicVideosWithFormat", () => {
  const twoMinutes = "PT2M";

  it("reads a landscape two-minute upload as long form", async () => {
    const readAspect = vi.fn(async () => "landscape" as const);
    const result = await selectRecentPublicVideosWithFormat(
      [video({ id: "land", duration: twoMinutes, viewCount: 100 })],
      readAspect,
    );
    expect(result.publishesShorts).toBe(false);
    expect(result.publishesLongForm).toBe(true);
    expect(readAspect).toHaveBeenCalledWith("land");
  });

  it("reads a vertical two-minute upload as a Short", async () => {
    const result = await selectRecentPublicVideosWithFormat(
      [video({ id: "vert", duration: twoMinutes, viewCount: 100 })],
      async () => "vertical",
    );
    expect(result.publishesShorts).toBe(true);
    expect(result.publishesLongForm).toBe(false);
  });

  it("probes the retained sample only, never every upload", async () => {
    const uploads = Array.from({ length: 30 }, (_, index) =>
      video({
        id: `v${String(index).padStart(2, "0")}`,
        publishedAt: `2026-02-${String(index + 1).padStart(2, "0")}T00:00:00Z`,
        duration: "PT1M",
        viewCount: 100,
      }),
    );
    const readAspect = vi.fn(async () => "vertical" as const);
    const result = await selectRecentPublicVideosWithFormat(uploads, readAspect);
    expect(result.retained.length).toBe(10);
    expect(readAspect).toHaveBeenCalledTimes(10);
  });

  it("skips the frame read when the duration already settles the format", async () => {
    const uploads = [
      video({ id: "long1", duration: "PT20M", viewCount: 100 }),
      video({ id: "long2", duration: "PT4M", viewCount: 200 }),
      video({ id: "short1", duration: "PT1M", viewCount: 300 }),
    ];
    const readAspect = vi.fn(async () => "vertical" as const);
    const result = await selectRecentPublicVideosWithFormat(uploads, readAspect);

    // Only the one-minute video needs its frame; the two others are long form already.
    expect(readAspect).toHaveBeenCalledTimes(1);
    expect(readAspect).toHaveBeenCalledWith("short1");
    expect(result.publishesShorts).toBe(true);
    expect(result.publishesLongForm).toBe(true);

    // A sample made only of long uploads costs no thumbnail read at all.
    const allLong = vi.fn(async () => "vertical" as const);
    await selectRecentPublicVideosWithFormat(
      [video({ id: "l1", duration: "PT30M" }), video({ id: "l2", duration: "PT8M" })],
      allLong,
    );
    expect(allLong).not.toHaveBeenCalled();
  });

  it("keeps the average, the sample and the date untouched", async () => {
    const uploads = [
      video({ id: "a", publishedAt: "2026-01-01T00:00:00Z", duration: "PT1M", viewCount: 100 }),
      video({ id: "b", publishedAt: "2026-01-02T00:00:00Z", duration: "PT1M", viewCount: 300 }),
    ];
    const plain = selectRecentPublicVideos(uploads);
    const refined = await selectRecentPublicVideosWithFormat(uploads, async () => "landscape");
    expect(refined.averageViews).toBe(plain.averageViews);
    expect(refined.lastActiveAt).toBe(plain.lastActiveAt);
    expect(refined.retained).toEqual(plain.retained);
  });

  it("falls back to the duration when no frame can be read", async () => {
    const uploads = [
      video({ id: "a", duration: "PT45S", viewCount: 100 }),
      video({ id: "b", duration: "PT20M", viewCount: 200 }),
    ];
    const failed = await selectRecentPublicVideosWithFormat(uploads, async () => null);
    expect(failed.publishesShorts).toBe(true);
    expect(failed.publishesLongForm).toBe(true);

    const noReader = await selectRecentPublicVideosWithFormat(uploads, null);
    expect(noReader.publishesShorts).toBe(true);
    expect(noReader.publishesLongForm).toBe(true);
  });

  it("leaves both flags null when nothing was measured", async () => {
    const result = await selectRecentPublicVideosWithFormat([video({ id: "x", viewCount: null })], async () => "vertical");
    expect(result.publishesShorts).toBeNull();
    expect(result.publishesLongForm).toBeNull();
  });
});
