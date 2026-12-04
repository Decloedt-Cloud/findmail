import type { YouTubeVideoDetails } from "@/lib/youtube/client";
import {
  AVERAGE_VIEWS_LIMIT,
  SHORTS_MAX_SECONDS,
  durationSeconds,
  selectRecentPublicVideos,
} from "@/lib/youtube/metrics";
import type { VideoAspect } from "@/lib/youtube/video-aspect";

export type AspectReader = (videoId: string) => Promise<VideoAspect | null>;

/** The retained sample is at most this many; probing beyond it buys nothing. */
const ASPECT_CONCURRENCY = 4;

export type PublishFormat = "short" | "long";

/**
 * Off with `SHORTS_ASPECT_PROBE=0` in the environment. On by default: the
 * duration alone misreads a landscape clip under three minutes as a Short.
 *
 * Never on in tests — a suite must not reach the thumbnail CDN.
 */
export function aspectProbeEnabled(): boolean {
  if (process.env.NODE_ENV === "test") return false;
  const raw = (process.env.SHORTS_ASPECT_PROBE ?? "").trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(raw);
}

/** One video's format. Duration settles it above three minutes; the frame settles the rest. */
export function classifyPublishFormat(seconds: number | null, aspect: VideoAspect | null): PublishFormat | null {
  if (seconds == null) return null;
  if (seconds > SHORTS_MAX_SECONDS) return "long";
  if (aspect === "vertical" || aspect === "square") return "short";
  if (aspect === "landscape") return "long";
  // No frame read: keep the duration-only reading rather than inventing one.
  return "short";
}

/** Bounded parallelism so ten probes stay a burst, not a flood. */
async function mapLimit<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await run(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

export function aspectReader(client: { readAspect?: AspectReader } | null | undefined): AspectReader | null {
  if (!client?.readAspect || !aspectProbeEnabled()) return null;
  return (videoId) => client.readAspect!(videoId);
}

/**
 * `selectRecentPublicVideos` plus the frame check, on the retained videos only.
 *
 * The average, the retention and the activity date are unchanged: this adds one
 * thumbnail read for a retained video **only when the duration leaves the
 * question open** — a 20-minute upload is long form whatever its frame, so it is
 * never probed. Never more than ten reads, and almost always fewer.
 * Without a reader — or when every probe misses — the duration-only verdict
 * stands exactly as before.
 */
export async function selectRecentPublicVideosWithFormat(
  videos: YouTubeVideoDetails[],
  readAspect?: AspectReader | null,
  limit = AVERAGE_VIEWS_LIMIT,
) {
  const activity = selectRecentPublicVideos(videos, limit);
  if (!readAspect || activity.retained.length === 0) return activity;

  const durationById = new Map(videos.map((video) => [video.id, durationSeconds(video.duration)]));
  // Above the ceiling the frame cannot change the verdict: skip those reads.
  const candidates = activity.retained.filter((video) => {
    const seconds = durationById.get(video.id) ?? null;
    return seconds == null || seconds <= SHORTS_MAX_SECONDS;
  });
  const aspects = await mapLimit(candidates, ASPECT_CONCURRENCY, (video) =>
    readAspect(video.id).catch(() => null),
  );
  const probed = new Map(candidates.map((video, index) => [video.id, aspects[index] ?? null]));
  const formats = activity.retained
    .map((video) =>
      classifyPublishFormat(durationById.get(video.id) ?? null, probed.get(video.id) ?? null),
    )
    .filter((format): format is PublishFormat => format != null);
  if (formats.length === 0) return activity;

  return {
    ...activity,
    publishesLongForm: formats.includes("long"),
    publishesShorts: formats.includes("short"),
  };
}
