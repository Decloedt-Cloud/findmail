import { logger } from "@/lib/logger";
import {
  RATE_LIMIT_WAITS_MS,
  YouTubeApiError,
  type YouTubeChannel,
  type YouTubeFetch,
  type YouTubeSearchItem,
  type YouTubeSearchPage,
  type YouTubeVideoDetails,
} from "@/lib/youtube/client";
import { readDeclaredCountryDetailed } from "@/lib/youtube/declared-country";
import { aspectProbeEnabled } from "@/lib/youtube/publish-format";
import { readVideoAspect, type VideoAspect } from "@/lib/youtube/video-aspect";

/**
 * Catalog reads through one Invidious instance. Search and channel pages do not
 * spend YouTube Data API units. The declared country comes from the public
 * About tab and stays empty when that read fails or the channel has none.
 */

/** One hung instance must not leave the match worker RUNNING. */
export const INVIDIOUS_REQUEST_TIMEOUT_MS = 15_000;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function rows(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Invidious sometimes returns an HTML troubleshooting blurb in `error`. */
function plainApiMessage(value: unknown, fallback: string) {
  const raw = text(value);
  if (!raw) return fallback;
  return raw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 300) || fallback;
}

function count(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Invidious sends unix seconds. A millisecond clock is left as-is. */
export function invidiousPublishedAt(value: unknown): string | null {
  const stamp = count(value);
  if (stamp == null || stamp <= 0) return null;
  const ms = stamp > 10_000_000_000 ? stamp : stamp * 1000;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** lengthSeconds becomes the ISO duration the view stats already understand. */
export function invidiousDuration(seconds: number | null): string | null {
  if (seconds == null || seconds < 0) return null;
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const rest = whole % 60;
  let duration = "PT";
  if (hours) duration += `${hours}H`;
  if (minutes) duration += `${minutes}M`;
  if (rest || (!hours && !minutes)) duration += `${rest}S`;
  return duration;
}

function thumbnail(value: unknown): string | null {
  const list = Array.isArray(value) ? value : [];
  let best: { url: string; width: number } | null = null;
  for (const item of list) {
    const record = asRecord(item);
    const url = text(record.url);
    if (!url) continue;
    const width = count(record.width) ?? 0;
    if (!best || width > best.width) best = { url, width };
  }
  return best?.url ?? null;
}

function handleFromUrl(value: string): string | null {
  const match = /@[\w.-]+/.exec(value);
  return match?.[0] ?? null;
}

function channelIdFromPlaylist(playlistId: string): string | null {
  return playlistId.startsWith("iv:") ? playlistId.slice(3) : null;
}

export function invidiousInstance(value: string | undefined): string | null {
  const raw = (value ?? "").trim().replace(/\/+$/, "");
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

export class InvidiousClient {
  /**
   * The channel JSON has no country field. Discover still drops empty countries
   * after `withCountry` reads the About tab (same bar as the Data API path).
   */
  readonly omitsDeclaredCountry = true;
  private readonly videos = new Map<string, YouTubeVideoDetails>();
  /**
   * Which channel each video belongs to. A comment read needs it to keep only
   * what the creator wrote; the video row itself carries no author id.
   */
  private readonly videoChannel = new Map<string, string>();

  constructor(
    private readonly origin: string,
    private readonly fetchImpl: YouTubeFetch,
    private readonly rateLimitWaitsMs: number[] = RATE_LIMIT_WAITS_MS,
    /** About-tab country. Keep on for discover — empty countries are not stored. */
    private readonly readCountry = true,
    private readonly requestTimeoutMs = INVIDIOUS_REQUEST_TIMEOUT_MS,
  ) {}

  private async withCountry(channel: YouTubeChannel): Promise<YouTubeChannel> {
    if (!this.readCountry) return channel;
    const result = await readDeclaredCountryDetailed(channel.id, this.fetchImpl, {
      invidiousOrigin: this.origin,
    });
    channel.country = result.country;
    /* A null country drops the channel downstream. Say why here, once: the
       callers only see the empty value, not a consent wall or a 429. */
    if (!result.country) {
      logger.info("declared country unreadable", {
        channelId: channel.id,
        printedLabel: result.label,
        attempts: result.attempts.map((attempt) => ({
          source: attempt.source,
          status: attempt.status,
          error: attempt.error ?? null,
        })),
      });
    }
    return channel;
  }

  private async get(path: string, params: Record<string, string | undefined> = {}): Promise<unknown> {
    const url = new URL(path, this.origin);
    for (const [key, value] of Object.entries(params)) {
      if (value) url.searchParams.set(key, value);
    }
    for (let attempt = 0; ; attempt += 1) {
      let response: Awaited<ReturnType<YouTubeFetch>>;
      try {
        response = await this.fetchImpl(url.toString(), {
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        });
      } catch (error) {
        const timedOut = error instanceof Error && (error.name === "TimeoutError" || /aborted|timeout/i.test(error.message));
        throw new YouTubeApiError(
          timedOut ? `Invidious request timed out after ${this.requestTimeoutMs}ms` : error instanceof Error ? error.message : "Invidious request failed",
          "RETRYABLE",
        );
      }
      const body = await response.json().catch(() => ({}));
      if (response.ok) return body;
      const message = plainApiMessage(
        asRecord(body).error,
        `Invidious request failed (${response.status})`,
      );
      // 429 is a burst and 503 a restarting instance: both clear by themselves.
      // A 500 on a channel browse is YouTube refusing that page — replaying it
      // costs 155s across the waits and returns the same 500, so it is final.
      const retryable = response.status === 429 || response.status === 503;
      if (retryable && attempt < this.rateLimitWaitsMs.length) {
        logger.warn("invidious request limited", { status: response.status, attempt: attempt + 1 });
        await new Promise((resolve) => setTimeout(resolve, this.rateLimitWaitsMs[attempt]));
        continue;
      }
      throw new YouTubeApiError(message, retryable ? "RETRYABLE" : "FATAL", response.status);
    }
  }

  async search(input: {
    query: string;
    type: "channel" | "video";
    regionCode?: string;
    relevanceLanguage?: string;
    publishedAfter?: string;
    channelId?: string;
    pageToken?: string;
    maxResults: number;
    order?: "date" | "rating" | "relevance" | "title" | "videoCount" | "viewCount";
  }): Promise<YouTubeSearchPage> {
    const page = Math.max(1, Number(input.pageToken) || 1);
    const sort = input.order === "date" ? "upload_date" : input.order === "viewCount" ? "view_count" : input.order === "rating" ? "rating" : "relevance";
    const body = await this.get("/api/v1/search", {
      q: input.query,
      type: input.type,
      page: String(page),
      sort_by: sort,
      region: input.regionCode,
    });
    const rows = Array.isArray(body) ? body : [];
    const items: YouTubeSearchItem[] = [];
    for (const row of rows) {
      const item = mapSearchHit(row, input.type, input.publishedAfter);
      if (!item) continue;
      if (input.channelId && item.channelId !== input.channelId) continue;
      items.push(item);
      if (items.length >= input.maxResults) break;
    }
    return {
      items,
      /* Any row means the query may have another page. A thin page is exactly the
         case that needs one: withholding the token made a small market repeat its
         first page on every call instead of reaching fresh channels. */
      nextPageToken: rows.length > 0 ? String(page + 1) : undefined,
    };
  }

  async listChannels(ids: string[]): Promise<YouTubeChannel[]> {
    const channels: YouTubeChannel[] = [];
    for (const id of ids) {
      const body = await this.get(`/api/v1/channels/${encodeURIComponent(id)}`);
      const channel = mapChannel(body);
      if (channel) channels.push(await this.withCountry(channel));
      for (const video of videoRows(asRecord(body).latestVideos)) {
        this.videos.set(video.id, video);
        this.videoChannel.set(video.id, id);
      }
    }
    return channels;
  }

  async listUploads(playlistId: string, maxResults = 20) {
    const channelId = channelIdFromPlaylist(playlistId);
    if (!channelId) return [];
    const body = await this.get(`/api/v1/channels/${encodeURIComponent(channelId)}/videos`, {
      sort_by: "newest",
    });
    const videos = videoRows(asRecord(body).videos ?? body).slice(0, maxResults);
    for (const video of videos) {
      this.videos.set(video.id, video);
      this.videoChannel.set(video.id, channelId);
    }
    return videos.map((video) => ({
      videoId: video.id,
      title: video.title,
      publishedAt: video.publishedAt,
    }));
  }

  async channelForHandle(handle: string): Promise<YouTubeChannel | null> {
    const name = handle.trim().replace(/^@/, "");
    if (!name) return null;
    try {
      const body = await this.get(`/api/v1/channels/${encodeURIComponent(`@${name}`)}`);
      const channel = mapChannel(body);
      return channel ? this.withCountry(channel) : null;
    } catch (error) {
      if (error instanceof YouTubeApiError && error.status === 404) return null;
      throw error;
    }
  }

  async channelIdForVideo(videoId: string): Promise<string | null> {
    const id = videoId.trim();
    if (!id) return null;
    try {
      const body = await this.get(`/api/v1/videos/${encodeURIComponent(id)}`);
      const authorId = text(asRecord(body).authorId) || null;
      if (authorId) this.videoChannel.set(id, authorId);
      return authorId;
    } catch (error) {
      if (error instanceof YouTubeApiError && error.status === 404) return null;
      throw error;
    }
  }

  /**
   * What the creator wrote under one of its videos. Invidious returns the whole
   * thread, so the author id is what separates the creator's own replies from
   * the audience's. One request per video, and only for a video already seen.
   */
  async listCommentTexts(videoId: string, maxResults = 20): Promise<string[]> {
    const id = videoId.trim();
    const channelId = this.videoChannel.get(id);
    if (!id || !channelId) return [];
    const limit = Math.min(20, Math.max(1, maxResults));
    let body: unknown;
    try {
      body = await this.get(`/api/v1/comments/${encodeURIComponent(id)}`);
    } catch (error) {
      /* A public instance without comments answers 404 or 500. That is a missing
         signal, not a failed read: language still comes from titles, descriptions
         and About. A rate limit is rethrown so the caller can cool down. */
      if (error instanceof YouTubeApiError && (error.status === 429 || error.status === 503)) throw error;
      return [];
    }
    const texts: string[] = [];
    for (const row of rows(asRecord(body).comments)) {
      const comment = asRecord(row);
      if (text(comment.authorId) !== channelId) continue;
      const content = text(comment.content).trim();
      if (content) texts.push(content);
      if (texts.length >= limit) break;
    }
    return texts;
  }

  async listVideos(ids: string[]) {
    const videos: YouTubeVideoDetails[] = [];
    for (const id of ids) {
      const cached = this.videos.get(id);
      if (cached) {
        videos.push(cached);
        continue;
      }
      const body = await this.get(`/api/v1/videos/${encodeURIComponent(id)}`);
      const video = mapVideo(body);
      if (!video) continue;
      this.videos.set(video.id, video);
      const authorId = text(asRecord(body).authorId);
      if (authorId) this.videoChannel.set(video.id, authorId);
      videos.push(video);
    }
    return videos;
  }

  /** Thumbnail CDN read, outside the instance — the frame is all Invidious lacks. */
  async readAspect(videoId: string): Promise<VideoAspect | null> {
    if (!aspectProbeEnabled()) return null;
    return readVideoAspect(videoId, fetch);
  }
}

function mapSearchHit(row: unknown, type: "channel" | "video", publishedAfter?: string): YouTubeSearchItem | null {
  const record = asRecord(row);
  const channelId = text(record.authorId);
  if (!channelId) return null;
  const publishedAt = invidiousPublishedAt(record.published);
  if (type === "video" && publishedAfter && publishedAt && publishedAt < publishedAfter) return null;
  const videoId = text(record.videoId);
  if (type === "video" && !videoId) return null;
  return {
    kind: type,
    channelId,
    videoId: videoId || undefined,
    title: text(record.author) || text(record.title),
    videoTitle: type === "video" ? text(record.title) : undefined,
    description: text(record.description),
    publishedAt: publishedAt ?? undefined,
    // Channel hits carry `subCount`; the caller can filter without a browse.
    subscriberCount: type === "channel" ? count(record.subCount) : null,
  };
}

function mapChannel(body: unknown): YouTubeChannel | null {
  const record = asRecord(body);
  const id = text(record.authorId);
  if (!id) return null;
  const subscribers = count(record.subCount);
  const authorUrl = text(record.authorUrl);
  return {
    id,
    title: text(record.author) || id,
    description: text(record.description),
    customUrl: handleFromUrl(authorUrl),
    country: null,
    defaultLanguage: null,
    thumbnailUrl: thumbnail(record.authorThumbnails),
    subscriberCount: subscribers,
    subscriberVisibility: subscribers == null ? "UNAVAILABLE" : "PUBLIC",
    videoCount: count(record.videoCount),
    viewCount: count(record.totalViews) == null ? null : String(count(record.totalViews)),
    keywords: [],
    uploadsPlaylistId: `iv:${id}`,
  };
}

function videoRows(value: unknown): YouTubeVideoDetails[] {
  const rows = Array.isArray(value) ? value : [];
  return rows.flatMap((row) => {
    const video = mapVideo(row);
    return video ? [video] : [];
  });
}

function mapVideo(body: unknown): YouTubeVideoDetails | null {
  const record = asRecord(body);
  const id = text(record.videoId);
  if (!id) return null;
  const views = count(record.viewCount);
  const length = count(record.lengthSeconds);
  return {
    id,
    title: text(record.title),
    description: text(record.description),
    publishedAt: invidiousPublishedAt(record.published),
    viewCount: views,
    privacyStatus: "public",
    liveBroadcastContent: record.liveNow === true ? "live" : "none",
    duration: invidiousDuration(length),
  };
}

export function createInvidiousClient(
  instance: string,
  fetchImpl: YouTubeFetch,
  rateLimitWaitsMs?: number[],
  options?: { readCountry?: boolean; requestTimeoutMs?: number },
) {
  const origin = invidiousInstance(instance);
  if (!origin) {
    throw new YouTubeApiError("INVIDIOUS_INSTANCE is not a valid URL", "NOT_CONFIGURED");
  }
  return new InvidiousClient(
    origin,
    fetchImpl,
    rateLimitWaitsMs,
    options?.readCountry !== false,
    options?.requestTimeoutMs ?? INVIDIOUS_REQUEST_TIMEOUT_MS,
  );
}
