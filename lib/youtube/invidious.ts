import { logger } from "@/lib/logger";
import {
  YouTubeApiError,
  type YouTubeChannel,
  type YouTubeFetch,
  type YouTubeSearchItem,
  type YouTubeSearchPage,
  type YouTubeVideoDetails,
} from "@/lib/youtube/client";
import { mapPool } from "@/lib/icp/map-pool";
import { readDeclaredCountryDetailed } from "@/lib/youtube/declared-country";
import { aspectProbeEnabled } from "@/lib/youtube/publish-format";
import { assertWithinDeadline, deadlineSignal, remainingMs, ReadBudgetExhausted } from "@/lib/youtube/read-deadline";
import { readVideoAspect, type VideoAspect } from "@/lib/youtube/video-aspect";

/**
 * Catalog reads through one Invidious instance. Search and channel pages do not
 * spend YouTube Data API units. The declared country comes from the public
 * About tab and stays empty when that read fails or the channel has none.
 */

/** One hung instance must not leave the match worker RUNNING. */
export const INVIDIOUS_REQUEST_TIMEOUT_MS = 15_000;

/**
 * Backoff after a 429/503, in seconds rather than in quota.
 *
 * `RATE_LIMIT_WAITS_MS` is the Data API's ladder (20 s, 45 s, 90 s) because a
 * 429 there means the daily quota is gone and only waiting helps. An Invidious
 * instance throttles per minute, so its 429 clears in seconds: inheriting the
 * Data API ladder made one throttled channel cost up to 155 s, which is more
 * than the whole match run is allowed. Two short waits, then let the caller
 * stop the live fill and keep what it already has.
 */
export const INVIDIOUS_RATE_LIMIT_WAITS_MS = [1_500, 3_000];

/**
 * Channels read at once, for the match only.
 *
 * Opt-in because the burst question depends on the pacer: `listChannels` is
 * concurrent only for a caller whose fetch reserves its start slots
 * (`paceReservedStarts`). A caller still on `paceYouTubeFetch` keeps 1.
 */
export const INVIDIOUS_CHANNEL_CONCURRENCY = 4;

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
  /**
   * `sort_by` is accepted by the endpoint and then not applied: a measured
   * `sort_by=upload_date` page returned 2025-12-09, 2026-09-09, 2025-12-09,
   * 2024-12-09, 2026-11-09 in that order. Two passes that differ only by `order`
   * therefore return the same rows, and the caller can collapse them.
   */
  readonly ignoresSearchOrder = true;
  private readonly videos = new Map<string, YouTubeVideoDetails>();
  /**
   * Which channel each video belongs to. A comment read needs it to keep only
   * what the creator wrote; the video row itself carries no author id.
   */
  private readonly videoChannel = new Map<string, string>();
  /**
   * Throttle answers seen on this instance, split by kind. A 429/503 is the
   * instance's own `rate_limit` (our burst, clears in seconds). A 500 is YouTube
   * refusing the instance, which no local retry fixes. Only a count tells the
   * difference between "the instance is throttling us" and "YouTube throttles
   * the instance" — a warn line per attempt is buried in a normal run.
   */
  private readonly limits = { instanceThrottle: 0, upstreamRefused: 0 };
  /**
   * The budget of the read phase this client is serving. Null between phases:
   * the same client is reused by the search, the read and the catalog, and each
   * answers to its own clock.
   */
  private deadlineAt: number | null = null;
  /** Every request this client makes, deadline-capped. Set in the constructor. */
  private readonly fetchImpl: YouTubeFetch;

  constructor(
    private readonly origin: string,
    fetchImpl: YouTubeFetch,
    private readonly rateLimitWaitsMs: number[] = INVIDIOUS_RATE_LIMIT_WAITS_MS,
    /** About-tab country. Keep on for discover — empty countries are not stored. */
    private readonly readCountry = true,
    private readonly requestTimeoutMs = INVIDIOUS_REQUEST_TIMEOUT_MS,
    /**
     * Channels read at once. 1 is the sequential loop: only a caller whose fetch
     * reserves its start slots can overlap latency without turning the read into
     * a burst, so this stays opt-in.
     */
    private readonly channelConcurrency = 1,
  ) {
    /* One wrapper for every request, including the ones that live in other
       modules (`readDeclaredCountryDetailed`, the About tab): they all receive
       `fetchImpl`, so the step deadline reaches them without each module having
       to learn about it. A request started past the deadline is refused outright
       rather than sent and abandoned. */
    this.fetchImpl = (url, init) => {
      assertWithinDeadline(this.deadlineAt);
      /* Outside a bounded read this is the fetch the caller passed, untouched:
         the step clock must not impose a timeout on flows that never had one. */
      if (this.deadlineAt == null) return fetchImpl(url, init);
      return fetchImpl(url, {
        ...init,
        signal: deadlineSignal(this.deadlineAt, this.requestTimeoutMs, init?.signal),
      });
    };
  }

  /** The step budget this client answers to. `null` outside a bounded read. */
  setDeadline(deadlineAt: number | null) {
    this.deadlineAt = deadlineAt;
  }

  private async withCountry(channel: YouTubeChannel): Promise<YouTubeChannel> {
    if (!this.readCountry) return channel;
    const result = await readDeclaredCountryDetailed(channel.id, this.fetchImpl, {
      invidiousOrigin: this.origin,
    });
    channel.country = result.country;
    /* Same page, same parse: the Links section is the only place a channel
       publishes its site without writing it in the description, and it is what
       the contact crawl follows. */
    if (result.links.length > 0) channel.links = result.links;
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
        /* The step budget, not the request timeout: the caller keeps what it
           read and stops. Reporting it as a retryable request failure would let
           the loop try the next channel into the same spent budget. */
        if (error instanceof ReadBudgetExhausted) throw error;
        if (this.deadlineAt != null && Date.now() >= this.deadlineAt) {
          throw new ReadBudgetExhausted(this.deadlineAt);
        }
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
      if (retryable) this.limits.instanceThrottle += 1;
      else if (response.status >= 500) this.limits.upstreamRefused += 1;
      if (retryable && attempt < this.rateLimitWaitsMs.length) {
        const wait = this.rateLimitWaitsMs[attempt];
        /* A wait that outlives the budget is not a wait, it is a silent overrun:
           the step would come back after its deadline having slept through it. */
        if (wait >= remainingMs(this.deadlineAt)) {
          throw new ReadBudgetExhausted(this.deadlineAt ?? Date.now() + wait);
        }
        logger.warn("invidious request limited", { status: response.status, attempt: attempt + 1 });
        await new Promise((resolve) => setTimeout(resolve, wait));
        continue;
      }
      throw new YouTubeApiError(message, retryable ? "RETRYABLE" : "FATAL", response.status);
    }
  }

  /**
   * What the instance answered about throttling during this run, read once at the
   * end. `instanceThrottle` counts our own 429/503 (readable in the instance's
   * `rate_limit`); `upstreamRefused` counts 5xx, i.e. YouTube refusing the
   * instance — the one case a private instance does not fix.
   */
  rateLimitStats() {
    return { ...this.limits };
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
    /* Invidious has no batch channel endpoint: one request each. When the caller
       allows it, read a few at once so their latency overlaps; the fetch pacer
       still owns the request rate. `mapPool` keeps the input order, which is the
       search order the funnel reads in waves. */
    const rows = await mapPool(ids, this.channelConcurrency, (id) => this.readChannel(id));
    return rows.filter((channel): channel is YouTubeChannel => channel !== null);
  }

  private async readChannel(id: string): Promise<YouTubeChannel | null> {
    const body = await this.get(`/api/v1/channels/${encodeURIComponent(id)}`);
    for (const video of videoRows(asRecord(body).latestVideos)) {
      this.videos.set(video.id, video);
      this.videoChannel.set(video.id, id);
    }
    const channel = mapChannel(body);
    return channel ? this.withCountry(channel) : null;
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

  /**
   * The full record of one video, from `/api/v1/videos/:id`.
   *
   * The channel's video listing carries no description — only this endpoint
   * does. The language and country read use descriptions as a second signal, so
   * a channel whose titles name nothing has no signal until they are read. One
   * request each, so only `enrichVideoDescriptions` pays for it, and only when
   * the titles left the question open.
   */
  async readVideoDetail(videoId: string): Promise<YouTubeVideoDetails | null> {
    const id = videoId.trim();
    if (!id) return null;
    const body = await this.get(`/api/v1/videos/${encodeURIComponent(id)}`);
    const video = mapVideo(body);
    if (!video) return null;
    this.videos.set(video.id, video);
    const authorId = text(asRecord(body).authorId);
    if (authorId) this.videoChannel.set(video.id, authorId);
    return video;
  }

  async listVideos(ids: string[]) {
    const videos: YouTubeVideoDetails[] = [];
    for (const id of ids) {
      const cached = this.videos.get(id);
      if (cached) {
        videos.push(cached);
        continue;
      }
      const video = await this.readVideoDetail(id);
      if (video) videos.push(video);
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
  options?: { readCountry?: boolean; requestTimeoutMs?: number; channelConcurrency?: number },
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
    Math.max(1, Math.floor(options?.channelConcurrency ?? 1)),
  );
}
