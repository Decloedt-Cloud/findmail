import { storedCountriesCover } from "@/lib/youtube/content-country";
import { aspectProbeEnabled } from "@/lib/youtube/publish-format";
import { assertWithinDeadline, deadlineSignal, remainingMs, ReadBudgetExhausted } from "@/lib/youtube/read-deadline";
import { readVideoAspect, type VideoAspect } from "@/lib/youtube/video-aspect";

export type YouTubeSearchItem = {
  kind: "channel" | "video";
  channelId: string;
  videoId?: string;
  title: string;
  videoTitle?: string;
  description: string;
  publishedAt?: string;
  /**
   * Subscribers, when the search itself reports them (Invidious does; the Data
   * API search does not). Lets a caller drop an out-of-band channel before
   * paying a separate channel read for a row it would discard.
   */
  subscriberCount?: number | null;
};

export type YouTubeSearchPage = {
  items: YouTubeSearchItem[];
  nextPageToken?: string;
};

export type SubscriberVisibility = "PUBLIC" | "HIDDEN" | "UNAVAILABLE";

export type YouTubeChannel = {
  id: string;
  title: string;
  description: string;
  customUrl: string | null;
  country: string | null;
  defaultLanguage: string | null;
  thumbnailUrl: string | null;
  subscriberCount: number | null;
  subscriberVisibility: SubscriberVisibility;
  videoCount: number | null;
  viewCount: string | null;
  keywords: string[];
  uploadsPlaylistId: string | null;
  /**
   * URLs from the About panel's Links section.
   *
   * Invidious does not expose them (its channel JSON carries only `authorUrl`
   * and the description text), and the Data API does not either, so both
   * clients fill this from the About page they already fetch for the country.
   */
  links?: string[];
};

export type YouTubeFetch = (url: string, init?: {
  signal?: AbortSignal;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  redirect?: RequestRedirect;
}) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  /** Present on the real `fetch` Response; used for About-page HTML. */
  text?: () => Promise<string>;
  /** Present on the real `fetch` Response; used for thumbnail aspect probes. */
  arrayBuffer?: () => Promise<ArrayBuffer>;
}>;

export class YouTubeApiError extends Error {
  constructor(
    message: string,
    readonly code: "QUOTA" | "RETRYABLE" | "FATAL" | "NOT_CONFIGURED",
    readonly status = 0,
  ) {
    super(message);
    this.name = "YouTubeApiError";
  }
}

type QuotaHandler = (units: number, operation: string, success: boolean, message?: string) => Promise<void> | void;

const COSTS = { search: 100, channels: 1, videos: 1, playlistItems: 1, commentThreads: 1 } as const;

export function dedupeIds(ids: string[]) {
  const seen = new Set<string>();
  const unique: string[] = [];
  let duplicates = 0;
  for (const id of ids) {
    const key = id.trim();
    if (!key) continue;
    if (seen.has(key)) duplicates += 1;
    else {
      seen.add(key);
      unique.push(key);
    }
  }
  return { unique, duplicates };
}

export function matchesSubscriberRange(
  visibility: SubscriberVisibility,
  count: number | null,
  min?: number | null,
  max?: number | null,
) {
  if (min == null && max == null) return true;
  if (visibility !== "PUBLIC" || count == null) return false;
  if (min != null && count < min) return false;
  if (max != null && count > max) return false;
  return true;
}

export function matchesDeclaredCountry(channelCountry: string | null, requested: string[]) {
  if (requested.length === 0) return true;
  if (!channelCountry) return false;
  return requested.map((country) => country.toUpperCase()).includes(channelCountry.toUpperCase());
}

export function matchesSearchCountry(
  creator: { country: string | null; discoveryRegion?: string | null; contentCountries?: string | null },
  requested: string[],
) {
  if (matchesDeclaredCountry(creator.country, requested)) return true;
  return storedCountriesCover(creator.contentCountries, requested);
}

export function parseYouTubeReference(value: string) {
  const trimmed = value.trim();
  if (/^UC[\w-]{20,}$/.test(trimmed)) return { channelId: trimmed };
  if (trimmed.startsWith("@")) return { handle: trimmed };
  try {
    const url = new URL(trimmed);
    const host = url.hostname.replace(/^www\./, "").toLowerCase();
    if (host === "youtu.be") {
      const videoId = url.pathname.split("/").filter(Boolean)[0];
      return videoId ? { videoId } : {};
    }
    if (host !== "youtube.com" && host !== "m.youtube.com") return {};
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] === "channel" && parts[1]) return { channelId: parts[1] };
    if (parts[0]?.startsWith("@")) return { handle: parts[0] };
    if (parts[0] === "watch") {
      const videoId = url.searchParams.get("v");
      return videoId ? { videoId } : {};
    }
    if ((parts[0] === "shorts" || parts[0] === "live") && parts[1]) return { videoId: parts[1] };
    return {};
  } catch {
    return {};
  }
}

export { estimateSearchQuota, inspectLimit } from "@/lib/youtube/estimate";

export function parseBrandingKeywords(value: string) {
  const keywords: string[] = [];
  const pattern = /"([^"]+)"|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(value))) {
    const token = (match[1] ?? match[2] ?? "").trim();
    if (!token) continue;
    keywords.push(token);
    if (keywords.length >= 20) break;
  }
  return keywords;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function googleReason(body: unknown) {
  const error = asRecord(asRecord(body).error);
  const errors = Array.isArray(error.errors) ? error.errors : [];
  const first = asRecord(errors[0]);
  return String(first.reason ?? error.status ?? "");
}

/** Waits before retrying a `rateLimitExceeded` response. Google's burst limit clears within minutes. */
export const RATE_LIMIT_WAITS_MS = [20_000, 45_000, 90_000];

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/** The public methods the catalog fill needs. YouTube and Invidious both satisfy it. */
export type CatalogClient = {
  /**
   * When true, the catalog response itself may omit country (Invidious). Discover
   * still requires a filled country after the About-tab read — empty is not stored.
   */
  omitsDeclaredCountry?: boolean;
  /**
   * When true, the search backend ignores the sort order. Invidious does: a
   * `sort_by=upload_date` query returns dates in no order at all, so two passes
   * that differ only by `order` ask the same question twice.
   */
  ignoresSearchOrder?: boolean;
  search: YouTubeClient["search"];
  listChannels: YouTubeClient["listChannels"];
  listUploads: YouTubeClient["listUploads"];
  listVideos: YouTubeClient["listVideos"];
  /**
   * The full record of one video, when the client has a per-video endpoint the
   * listing does not need. Invidious returns titles only from the channel video
   * list; the description lives here. Optional so a client that already returns
   * descriptions in `listVideos` pays nothing.
   */
  readVideoDetail?: (videoId: string) => Promise<YouTubeVideoDetails | null>;
  listCommentTexts: YouTubeClient["listCommentTexts"];
  channelForHandle: YouTubeClient["channelForHandle"];
  channelIdForVideo: YouTubeClient["channelIdForVideo"];
  /**
   * The video's real frame shape, from its thumbnail. Read only for the retained
   * sample — Shorts need it, and the Data API exposes no aspect ratio.
   */
  readAspect?: (videoId: string) => Promise<VideoAspect | null>;
  /**
   * The clock of the read phase this client is serving, in epoch ms, or null
   * when the caller set no step budget. Past it, a request is refused before it
   * is sent and an in-flight one is aborted (`ReadBudgetExhausted`). Optional so
   * a test double satisfies `CatalogClient` without carrying a clock.
   */
  setDeadline?: (deadlineAt: number | null) => void;
};

export class YouTubeClient {
  /** One request must not outlive the step it belongs to. */
  private static readonly REQUEST_TIMEOUT_MS = 20_000;
  /** The step budget this client answers to. Null outside a bounded read. */
  private deadlineAt: number | null = null;
  /** Every request this client makes, deadline-capped. Set in the constructor. */
  private readonly fetchImpl: YouTubeFetch;

  constructor(
    private readonly apiKey: string,
    fetchImpl: YouTubeFetch,
    private readonly onQuota?: QuotaHandler,
    private readonly beforeRequest?: (units: number) => Promise<void> | void,
    private readonly rateLimitWaitsMs: number[] = RATE_LIMIT_WAITS_MS,
  ) {
    if (!apiKey) {
      throw new YouTubeApiError("YOUTUBE_API_KEY is not configured", "NOT_CONFIGURED");
    }
    /* Same wrapper as the Invidious client: the read loops ask their clock
       between channels, and one channel is several requests. */
    this.fetchImpl = (url, init) => {
      assertWithinDeadline(this.deadlineAt);
      /* Outside a bounded read this stays the fetch the caller passed, with no
         timeout added: only a phase with a clock gets one. */
      if (this.deadlineAt == null) return fetchImpl(url, init);
      const signal = deadlineSignal(this.deadlineAt, YouTubeClient.REQUEST_TIMEOUT_MS, init?.signal);
      return fetchImpl(url, { ...init, signal });
    };
  }

  /** The step budget this client answers to. `null` outside a bounded read. */
  setDeadline(deadlineAt: number | null) {
    this.deadlineAt = deadlineAt;
  }

  private async get(path: string, params: Record<string, string | undefined>, operation: keyof typeof COSTS) {
    const url = new URL(`https://www.googleapis.com/youtube/v3/${path}`);
    url.searchParams.set("key", this.apiKey);
    for (const [key, value] of Object.entries(params)) {
      if (value) url.searchParams.set(key, value);
    }
    for (let attempt = 0; ; attempt += 1) {
      await this.beforeRequest?.(COSTS[operation]);
      let response: Awaited<ReturnType<YouTubeFetch>>;
      try {
        response = await this.fetchImpl(url.toString());
      } catch (error) {
        if (error instanceof ReadBudgetExhausted) throw error;
        if (this.deadlineAt != null && Date.now() >= this.deadlineAt) {
          throw new ReadBudgetExhausted(this.deadlineAt);
        }
        await this.onQuota?.(COSTS[operation], operation, false, "network");
        throw new YouTubeApiError(error instanceof Error ? error.message : "YouTube request failed", "RETRYABLE");
      }
      const body = await response.json().catch(() => ({}));
      if (response.ok) {
        await this.onQuota?.(COSTS[operation], operation, true);
        return body;
      }
      const reason = googleReason(body);
      const quota = /quota|dailyLimit/i.test(reason);
      const rateLimited = !quota && /rateLimit/i.test(reason);
      if (rateLimited && attempt < this.rateLimitWaitsMs.length) {
        // Google rejected this call without charging it, so log it with 0 units and wait before retrying.
        const wait = this.rateLimitWaitsMs[attempt];
        /* Sleeping through the deadline would report a step that ended on time
           while it was asleep. Past the budget, stop and keep what was read. */
        if (wait >= remainingMs(this.deadlineAt)) {
          throw new ReadBudgetExhausted(this.deadlineAt ?? Date.now() + wait);
        }
        await this.onQuota?.(0, operation, false, `${reason} (retry ${attempt + 1})`);
        await sleep(wait);
        continue;
      }
      const retryable = quota ? false : response.status === 429 || response.status >= 500 || rateLimited;
      await this.onQuota?.(COSTS[operation], operation, false, reason || String(response.status));
      throw new YouTubeApiError(
        quota
          ? "YouTube Data API quota is exhausted. Try again after the quota resets."
          : `YouTube Data API request failed (${reason || response.status})`,
        quota ? "QUOTA" : retryable ? "RETRYABLE" : "FATAL",
        response.status,
      );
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
    const body = asRecord(
      await this.get(
        "search",
        {
          part: "snippet",
          q: input.query,
          type: input.type,
          channelId: input.channelId,
          regionCode: input.regionCode,
          relevanceLanguage: input.relevanceLanguage,
          publishedAfter: input.publishedAfter,
          pageToken: input.pageToken,
          order: input.order && input.order !== "relevance" ? input.order : undefined,
          maxResults: String(Math.min(50, Math.max(1, input.maxResults))),
        },
        "search",
      ),
    );
    const rawItems = Array.isArray(body.items) ? body.items : [];
    const items: YouTubeSearchItem[] = [];
    for (const item of rawItems) {
      const record = asRecord(item);
      const id = asRecord(record.id);
      const snippet = asRecord(record.snippet);
      const channelId = String(id.channelId ?? snippet.channelId ?? "");
      if (!channelId) continue;
      items.push({
        kind: input.type,
        channelId,
        videoId: typeof id.videoId === "string" ? id.videoId : undefined,
        title: String(snippet.channelTitle ?? snippet.title ?? ""),
        videoTitle: input.type === "video" ? String(snippet.title ?? "") : undefined,
        description: String(snippet.description ?? ""),
        publishedAt: typeof snippet.publishedAt === "string" ? snippet.publishedAt : undefined,
      });
    }
    return {
      nextPageToken: typeof body.nextPageToken === "string" ? body.nextPageToken : undefined,
      items,
    };
  }

  async listChannels(ids: string[]): Promise<YouTubeChannel[]> {
    if (ids.length === 0) return [];
    const body = asRecord(
      await this.get(
        "channels",
        {
          part: "snippet,statistics,brandingSettings,contentDetails,status",
          id: ids.slice(0, 50).join(","),
          maxResults: "50",
        },
        "channels",
      ),
    );
    return (Array.isArray(body.items) ? body.items : []).map((item) => mapChannel(item));
  }

  async channelForHandle(handle: string): Promise<YouTubeChannel | null> {
    const body = asRecord(
      await this.get(
        "channels",
        { part: "snippet,statistics,brandingSettings,contentDetails,status", forHandle: handle.replace(/^@/, "") },
        "channels",
      ),
    );
    const first = Array.isArray(body.items) ? body.items[0] : null;
    return first ? mapChannel(first) : null;
  }

  async listUploads(playlistId: string, maxResults = 20) {
    const wanted = Math.min(200, Math.max(1, maxResults));
    const items: { videoId: string; title: string; publishedAt: string | null }[] = [];
    let pageToken = "";
    while (items.length < wanted) {
      const body = asRecord(
        await this.get(
          "playlistItems",
          {
            part: "snippet,contentDetails",
            playlistId,
            maxResults: String(Math.min(50, wanted - items.length)),
            ...(pageToken ? { pageToken } : {}),
          },
          "playlistItems",
        ),
      );
      for (const item of Array.isArray(body.items) ? body.items : []) {
        const record = asRecord(item);
        const content = asRecord(record.contentDetails);
        const snippet = asRecord(record.snippet);
        const resource = asRecord(snippet.resourceId);
        const videoId = String(content.videoId ?? resource.videoId ?? "");
        if (!videoId) continue;
        const published = content.videoPublishedAt ?? snippet.publishedAt;
        items.push({
          videoId,
          title: String(snippet.title ?? ""),
          publishedAt: typeof published === "string" ? published : null,
        });
      }
      pageToken = typeof body.nextPageToken === "string" ? body.nextPageToken : "";
      if (!pageToken) break;
    }
    return items;
  }

  async listVideos(ids: string[]) {
    if (ids.length === 0) return [];
    const videos = [];
    for (let index = 0; index < ids.length; index += 50) {
      videos.push(...(await this.listVideoPage(ids.slice(index, index + 50))));
    }
    return videos;
  }

  private async listVideoPage(ids: string[]) {
    const body = asRecord(
      await this.get(
        "videos",
        {
          part: "snippet,statistics,status,contentDetails",
          id: ids.join(","),
          maxResults: "50",
        },
        "videos",
      ),
    );
    return (Array.isArray(body.items) ? body.items : []).map((item) => mapVideo(item));
  }

  /** Comments the channel wrote on its own video. Viewer comments are left out. */
  async listCommentTexts(videoId: string, maxResults = 20): Promise<string[]> {
    try {
      const body = asRecord(
        await this.get(
          "commentThreads",
          {
            part: "snippet,replies",
            videoId,
            maxResults: String(Math.min(20, Math.max(1, maxResults))),
            order: "relevance",
            textFormat: "plainText",
          },
          "commentThreads",
        ),
      );
      const texts: string[] = [];
      for (const item of Array.isArray(body.items) ? body.items : []) {
        const thread = asRecord(item);
        const threadSnippet = asRecord(thread.snippet);
        const channelId = String(threadSnippet.channelId ?? "");
        const top = asRecord(threadSnippet.topLevelComment);
        const snippet = asRecord(top.snippet);
        const author = String(asRecord(snippet.authorChannelId).value ?? "");
        const text = String(snippet.textOriginal ?? snippet.textDisplay ?? "").trim();
        if (text && channelId && author === channelId) texts.push(text);
        const replies = asRecord(thread.replies);
        for (const reply of Array.isArray(replies.comments) ? replies.comments : []) {
          const replySnippet = asRecord(asRecord(reply).snippet);
          const replyAuthor = String(asRecord(replySnippet.authorChannelId).value ?? "");
          const replyText = String(replySnippet.textOriginal ?? replySnippet.textDisplay ?? "").trim();
          if (replyText && channelId && replyAuthor === channelId) texts.push(replyText);
        }
      }
      return texts;
    } catch (error) {
      if (error instanceof YouTubeApiError && error.code === "QUOTA") throw error;
      return [];
    }
  }

  async channelIdForVideo(videoId: string): Promise<string | null> {
    const body = asRecord(await this.get("videos", { part: "snippet", id: videoId }, "videos"));
    const first = Array.isArray(body.items) ? asRecord(body.items[0]) : null;
    const snippet = asRecord(first?.snippet);
    return typeof snippet.channelId === "string" ? snippet.channelId : null;
  }

  /**
   * The video's frame shape, from the thumbnail CDN.
   *
   * Deliberately not `this.fetchImpl`: that one is paced for the catalog (up to
   * 3 s between calls), which would turn ten frame reads into half a minute.
   * `i.ytimg.com` is a static CDN with no player rate limit. Off in tests, so no
   * suite ever touches the network.
   */
  async readAspect(videoId: string): Promise<VideoAspect | null> {
    if (!aspectProbeEnabled()) return null;
    return readVideoAspect(videoId, fetch);
  }
}

function mapChannel(item: unknown): YouTubeChannel {
  const record = asRecord(item);
  const snippet = asRecord(record.snippet);
  const statistics = asRecord(record.statistics);
  const branding = asRecord(asRecord(record.brandingSettings).channel);
  const thumbnails = asRecord(snippet.thumbnails);
  const thumb = asRecord(thumbnails.high ?? thumbnails.medium ?? thumbnails.default);
  const hidden = statistics.hiddenSubscriberCount === true;
  const hasSubscriberCount = typeof statistics.subscriberCount === "string" || typeof statistics.subscriberCount === "number";
  const description = String(branding.description || snippet.description || "");
  return {
    id: String(record.id ?? ""),
    title: String(snippet.title ?? ""),
    description,
    customUrl: typeof snippet.customUrl === "string" ? snippet.customUrl : null,
    country: typeof snippet.country === "string" ? snippet.country.toUpperCase() : null,
    defaultLanguage: typeof snippet.defaultLanguage === "string" ? snippet.defaultLanguage : null,
    thumbnailUrl: typeof thumb.url === "string" ? thumb.url : null,
    subscriberCount: hidden || !hasSubscriberCount ? null : Number(statistics.subscriberCount),
    subscriberVisibility: hidden ? "HIDDEN" : hasSubscriberCount ? "PUBLIC" : "UNAVAILABLE",
    videoCount: statistics.videoCount == null ? null : Number(statistics.videoCount),
    viewCount: statistics.viewCount == null ? null : String(statistics.viewCount),
    keywords: typeof branding.keywords === "string" ? parseBrandingKeywords(branding.keywords) : [],
    uploadsPlaylistId: typeof asRecord(asRecord(record.contentDetails).relatedPlaylists).uploads === "string"
      ? String(asRecord(asRecord(record.contentDetails).relatedPlaylists).uploads)
      : null,
  };
}

export type YouTubeVideoDetails = {
  id: string;
  title: string;
  description: string;
  publishedAt: string | null;
  viewCount: number | null;
  privacyStatus: string | null;
  liveBroadcastContent: string | null;
  /** ISO 8601 duration from contentDetails, when videos.list asked for it. */
  duration?: string | null;
  defaultLanguage?: string | null;
  defaultAudioLanguage?: string | null;
};

function mapVideo(item: unknown): YouTubeVideoDetails {
  const record = asRecord(item);
  const snippet = asRecord(record.snippet);
  const statistics = asRecord(record.statistics);
  const status = asRecord(record.status);
  const content = asRecord(record.contentDetails);
  const views = statistics.viewCount;
  const viewCount = typeof views === "string" || typeof views === "number" ? Number(views) : null;
  return {
    id: String(record.id ?? ""),
    title: String(snippet.title ?? ""),
    description: String(snippet.description ?? ""),
    publishedAt: typeof snippet.publishedAt === "string" ? snippet.publishedAt : null,
    viewCount: viewCount != null && Number.isFinite(viewCount) ? viewCount : null,
    privacyStatus: typeof status.privacyStatus === "string" ? status.privacyStatus : null,
    liveBroadcastContent: typeof snippet.liveBroadcastContent === "string" ? snippet.liveBroadcastContent : null,
    duration: typeof content.duration === "string" ? content.duration : null,
    defaultLanguage: typeof snippet.defaultLanguage === "string" ? snippet.defaultLanguage : null,
    defaultAudioLanguage: typeof snippet.defaultAudioLanguage === "string" ? snippet.defaultAudioLanguage : null,
  };
}

export async function paginateSearch(
  client: YouTubeClient,
  input: {
    query: string;
    type: "channel" | "video";
    regionCode?: string;
    relevanceLanguage?: string;
    publishedAfter?: string;
    maxResults: number;
  },
) {
  const items: YouTubeSearchItem[] = [];
  let pageToken: string | undefined;
  do {
    const page = await client.search({
      ...input,
      pageToken,
      maxResults: Math.min(50, input.maxResults - items.length),
    });
    items.push(...page.items);
    pageToken = page.nextPageToken;
  } while (pageToken && items.length < input.maxResults);
  return items.slice(0, input.maxResults);
}

export function createYouTubeClient(
  fetchImpl: YouTubeFetch,
  onQuota?: QuotaHandler,
  beforeRequest?: (units: number) => Promise<void> | void,
) {
  const apiKey = process.env.YOUTUBE_API_KEY?.trim() ?? "";
  if (!apiKey) {
    throw new YouTubeApiError("YOUTUBE_API_KEY is not configured", "NOT_CONFIGURED");
  }
  return new YouTubeClient(apiKey, fetchImpl, onQuota, beforeRequest);
}
