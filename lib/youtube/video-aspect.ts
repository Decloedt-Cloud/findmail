import type { YouTubeFetch } from "@/lib/youtube/client";

/**
 * The real shape of a video, read from its thumbnail.
 *
 * YouTube's Shorts rule has two halves: three minutes or less **and** a square
 * or vertical frame. The Data API exposes the duration but no aspect ratio.
 * `i.ytimg.com` does expose it, through the `oar` ("original aspect ratio")
 * derivatives: the plain `maxresdefault` and `hqdefault` are letterboxed to 16:9
 * even for a vertical video, so only `oar2` / `oardefault` tell the truth.
 *
 * These reads go to a static image CDN, not to `youtube.com`: they cost no API
 * unit and never touch the player endpoints that rate-limit a datacenter IP.
 */

export type VideoAspect = "vertical" | "square" | "landscape";

const THUMBNAIL_BASE = "https://i.ytimg.com/vi";

/** `oar2` is the largest original-ratio derivative; `oardefault` is the fallback. */
const THUMBNAIL_NAMES = ["oar2", "oardefault"] as const;

const DEFAULT_TIMEOUT_MS = 4_000;

/** Only answered probes are cached, so a derivative generated later is still found. */
const ASPECT_CACHE_LIMIT = 5_000;
const aspectCache = new Map<string, VideoAspect>();

function remember(videoId: string, aspect: VideoAspect) {
  if (aspectCache.size >= ASPECT_CACHE_LIMIT) {
    const oldest = aspectCache.keys().next();
    if (!oldest.done) aspectCache.delete(oldest.value);
  }
  aspectCache.set(videoId, aspect);
}

/** Width and height from a JPEG's start-of-frame segment. */
export function jpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 2;
  while (at + 9 <= bytes.length) {
    if (bytes[at] !== 0xff) {
      at += 1;
      continue;
    }
    const marker = bytes[at + 1]!;
    // Standalone markers carry no length field.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    // Start of scan: the frame header already passed if it was going to appear.
    if (marker === 0xd9 || marker === 0xda) break;
    const isFrameHeader = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrameHeader) {
      return { width: view.getUint16(at + 7), height: view.getUint16(at + 5) };
    }
    const length = view.getUint16(at + 2);
    if (length < 2) break;
    at += 2 + length;
  }
  return null;
}

/** A square frame counts as a Short; a 1.02 ratio is still square, 1.08 is not. */
export function aspectOf(size: { width: number; height: number }): VideoAspect {
  const ratio = size.width / size.height;
  if (Math.abs(ratio - 1) <= 0.05) return "square";
  return ratio < 1 ? "vertical" : "landscape";
}

async function fetchThumbnailSize(
  url: string,
  fetchImpl: YouTubeFetch,
  timeoutMs: number,
): Promise<{ width: number; height: number } | null> {
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    // Mocks in tests carry only `json`; that is a miss, not a crash.
    if (typeof response.arrayBuffer !== "function") return null;
    const bytes = new Uint8Array(await response.arrayBuffer());
    return jpegSize(bytes);
  } catch {
    return null;
  }
}

/**
 * Reads the aspect ratio of one video, or `null` when no derivative answers.
 * Never throws: a missing thumbnail must not fail a channel read.
 */
export async function readVideoAspect(
  videoId: string,
  fetchImpl: YouTubeFetch,
  options?: { timeoutMs?: number },
): Promise<VideoAspect | null> {
  if (!/^[\w-]{11}$/.test(videoId)) return null;
  const cached = aspectCache.get(videoId);
  if (cached) return cached;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  for (const name of THUMBNAIL_NAMES) {
    const size = await fetchThumbnailSize(`${THUMBNAIL_BASE}/${videoId}/${name}.jpg`, fetchImpl, timeoutMs);
    if (!size) continue;
    const aspect = aspectOf(size);
    remember(videoId, aspect);
    return aspect;
  }
  return null;
}

/** Test seam: the cache would otherwise carry one case into the next. */
export function clearVideoAspectCache() {
  aspectCache.clear();
}
