import { publicContactsFromDescriptions } from "@/lib/youtube/contacts";
import {
  inspectLimit,
  matchesDeclaredCountry,
  matchesSubscriberRange,
  YouTubeApiError,
  type YouTubeChannel,
  type CatalogClient,
  type YouTubeSearchItem,
  type YouTubeVideoDetails,
} from "@/lib/youtube/client";
import { logger } from "@/lib/logger";
import { audienceSearchPasses, type AudienceSearchPass } from "@/lib/youtube/audience";
import { matchTerms, searchLanguage, searchQueries } from "@/lib/youtube/terms";
import { AVERAGE_VIEWS_METHOD, fitViewCount } from "@/lib/youtube/metrics";
import { aspectReader, selectRecentPublicVideosWithFormat } from "@/lib/youtube/publish-format";
import { MAX_CREATOR_SUBSCRIBERS } from "@/lib/constants";
import { ALIAS_PAGES_PER_QUERY, EMPTY_PAGE_LIMIT, MAX_PAGES_PER_QUERY } from "@/lib/youtube/estimate";
import { qualifiesForStorage } from "@/lib/youtube/qualify";
import type { EmailCandidate } from "@/lib/email/discovery";

export type DiscoveryQuery = {
  keywords: string[];
  countries: string[];
  language?: string | null;
  minSubscribers?: number | null;
  maxSubscribers?: number | null;
  maxResults: number;
  recencyDays?: number | null;
  excludeChannelIds?: string[];
  /**
   * Wording order to search, market first. Defaults to `searchQueries` for each
   * keyword. The nightly pool passes `searchTerms`, which puts the market's own
   * wording before the English phrase.
   */
  terms?: string[];
  /**
   * Sort passes. Defaults to `audienceSearchPasses`. The pool passes
   * `harvestSearchPasses` (video only): a channel-name search answers with
   * shops called "… Streetwear" that the country filter then rejects.
   */
  passes?: AudienceSearchPass[];
  /** Pages walked per wording. Defaults to 8 for the first wording, 2 for aliases. */
  pagesPerTerm?: number;
  /**
   * Hard cap on `search.list` calls. The nightly pool derives it from its unit
   * budget so the run ends cleanly instead of throwing at the quota ceiling.
   */
  searchCallBudget?: number;
};

export type MatchedVideo = {
  title: string | null;
  url: string | null;
  views: number | null;
  publishedAt: string | null;
};

export type DiscoveredChannel = YouTubeChannel & {
  discoveryRegion: string | null;
  recentVideoPublishedAt: string | null;
  lastActiveAt: string | null;
  averageViews: number | null;
  averageViewsMethod: string;
  matchedKeywords: string[];
  matchedVideo: MatchedVideo;
  relevanceScore: number;
  recentTitles?: string[];
  publishesLongForm?: boolean | null;
  publishesShorts?: boolean | null;
  instagramUrl: string | null;
  twitterUrl: string | null;
  tiktokUrl: string | null;
  officialWebsiteUrl: string | null;
  websiteEvidence: string;
  descriptionEmails: EmailCandidate[];
};

export type DiscoveryProgress = {
  phase: "searching" | "reading" | "saving";
  scanned: number;
  found: number;
};

export type DiscoveryHooks = {
  onProgress?: (progress: DiscoveryProgress) => void | Promise<void>;
  onChannel?: (channel: DiscoveredChannel) => void | Promise<void>;
};

export function isAutoTopicChannel(title: string) {
  return title.trim().endsWith(" - Topic");
}

const TOPIC_ALIASES: Record<string, string[]> = {
  ai: ["artificial intelligence"],
  "artificial intelligence": ["ai"],
  tech: ["technology", "technologie"],
  technology: ["tech", "technologie"],
  saas: ["software as a service"],
  "software as a service": ["saas"],
  food: ["cooking", "cook", "recipe", "recipes", "chef", "cuisine", "recette"],
  cooking: ["food", "cuisine", "recette"],
  beauty: ["makeup", "skincare", "cosmetics", "beauté", "maquillage"],
  makeup: ["beauty", "beauté", "maquillage"],
  fitness: ["workout", "workouts", "gym", "musculation"],
  workout: ["fitness", "musculation"],
  finance: ["investing", "investment", "investor", "bourse"],
  investing: ["finance"],
  gaming: ["gamer", "gameplay", "jeu vidéo"],
  gamer: ["gaming"],
  music: ["musician", "songwriter", "musique"],
  musician: ["music"],
  education: ["teacher", "éducation"],
  travel: ["traveler", "tourism", "voyage"],
  business: ["entreprise", "entrepreneur", "entrepreneuriat"],
  entrepreneur: ["business", "entreprise", "entrepreneuriat"],
  entreprise: ["business", "entrepreneur", "entrepreneuriat"],
  comedy: ["comedian"],
  fintech: ["neobank", "néobanque", "open banking", "banque en ligne"],
  neobank: ["fintech", "néobanque"],
  néobanque: ["fintech", "neobank"],
  fashion: ["clothing", "outfit", "mode"],
  clothing: ["fashion", "mode"],
  skincare: ["makeup", "beauty", "beauté", "maquillage"],
  software: ["saas", "logiciel"],
  wellness: ["health", "santé"],
  health: ["wellness", "santé"],
  "home decor": ["interior", "décoration", "decoration"],
  interior: ["home decor", "décoration"],
  entertainment: ["divertissement"],
  cars: ["automotive", "voiture"],
  automotive: ["cars", "voiture"],
  pets: ["animals", "animaux"],
  parenting: ["parentalité"],
  ecommerce: ["online store", "boutique en ligne"],
  nonprofit: ["charity", "bénévolat"],
  "real estate": ["property", "immobilier"],
  crypto: ["blockchain", "cryptomonnaie"],
  blockchain: ["crypto", "cryptomonnaie"],
  photography: ["photographer", "photographie"],
  diy: ["crafts", "bricolage"],
  crafts: ["diy", "bricolage"],
  sustainability: ["environment", "écologie"],
};

export function searchRelevance(input: {
  title: string;
  handle: string | null;
  description?: string | null;
  keywords: string[];
  hasEmail: boolean;
}) {
  const tier = topicTier(input);
  let score = 0;
  if (hits(input.title, input.keywords)) score += 5;
  if (input.handle && hits(input.handle, input.keywords)) score += 3;
  if (input.description && hits(input.description, input.keywords)) score += 4;
  if (tier === "strong") score += 2;
  if (input.hasEmail) score += 1;
  return score;
}

/** On-topic only from channel name, handle, or description — never from a video title alone. */
export function topicTier(input: {
  title: string;
  handle: string | null;
  description?: string | null;
  keywords: string[];
}): "strong" | "none" {
  const name = hits(input.title, input.keywords) || (input.handle ? hits(input.handle, input.keywords) : false);
  const description = input.description ? hits(input.description, input.keywords) : false;
  if (name || description) return "strong";
  return "none";
}

function hits(text: string, keywords: string[]) {
  return keywords.some((keyword) => keywordHit(text, keyword));
}

function keywordHit(text: string, keyword: string) {
  return matchTerms(keyword).some((term) => termHit(text, term));
}

function termHit(text: string, term: string) {
  const trimmed = term.trim();
  if (!trimmed) return false;
  if (containsTerm(text, trimmed)) return true;
  const words = trimmed.toLowerCase().split(/\s+/).filter(Boolean);
  for (const word of [trimmed.toLowerCase(), ...words]) {
    for (const alias of TOPIC_ALIASES[word] ?? []) {
      if (containsTerm(text, alias)) return true;
    }
  }
  return false;
}

function containsTerm(text: string, keyword: string) {
  const needle = keyword.trim();
  if (!needle) return false;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{N}])`, "iu").test(text);
}

export async function discoverYouTubeChannels(
  client: CatalogClient,
  query: DiscoveryQuery,
  shouldStop: () => boolean | Promise<boolean> = () => false,
  hooks?: DiscoveryHooks,
) {
  const wanted = query.maxResults;
  const cap = inspectLimit(wanted);
  const seen = new Set<string>();
  const listedIds = new Set<string>();
  const recentByChannel = new Map<string, string>();
  const keywordsByChannel = new Map<string, Set<string>>();
  const regionByChannel = new Map<string, string>();
  const matchedByChannel = new Map<string, { videoId: string; title: string; description: string; publishedAt?: string }>();
  const kept: DiscoveredChannel[] = [];
  const pending: DiscoveredChannel[] = [];
  const persisted = new Set<string>();
  const excluded = new Set(query.excludeChannelIds ?? []);
  let filteredOut = 0;
  let duplicates = 0;
  const publishedAfter =
    query.recencyDays && query.recencyDays > 0
      ? new Date(Date.now() - query.recencyDays * 24 * 60 * 60 * 1000).toISOString()
      : undefined;
  const countries = query.countries.length > 0 ? query.countries : [""];

  async function report(phase: DiscoveryProgress["phase"]) {
    await hooks?.onProgress?.({ phase, scanned: seen.size, found: kept.length });
  }

  async function accept(channel: DiscoveredChannel) {
    if (persisted.has(channel.id) || kept.some((item) => item.id === channel.id)) return;
    const evidence = {
      title: channel.title,
      handle: channel.customUrl,
      description: channel.description,
      keywords: query.keywords,
    };
    channel.relevanceScore = searchRelevance({ ...evidence, hasEmail: channel.descriptionEmails.length > 0 });
    const tier = topicTier(evidence);
    if (tier !== "strong") {
      filteredOut += 1;
      return;
    }
    if (!qualifiesForStorage({
      lastActiveAt: channel.lastActiveAt,
      subscriberCount: channel.subscriberCount,
      subscriberVisibility: channel.subscriberVisibility,
      averageViews: channel.averageViews,
    })) {
      filteredOut += 1;
      return;
    }
    if (kept.length >= wanted) return;
    kept.push(channel);
    persisted.add(channel.id);
    await hooks?.onChannel?.(channel);
    await report("reading");
  }

  function stampMatched(channel: DiscoveredChannel) {
    const matched = matchedByChannel.get(channel.id);
    if (!matched) return;
    channel.matchedVideo = {
      title: matched.title,
      url: `https://www.youtube.com/watch?v=${matched.videoId}`,
      views: channel.matchedVideo.views,
      publishedAt: matched.publishedAt ?? channel.matchedVideo.publishedAt,
    };
  }

  async function flushPending() {
    if (pending.length === 0) return;
    const batch = pending.splice(0, pending.length);
    for (const channel of batch) stampMatched(channel);
    await report("reading");
    await enrichActivity(client, batch, matchedByChannel, shouldStop);
    for (const channel of batch) await accept(channel);
  }

  const remember = (hit: YouTubeSearchItem, keyword: string, country: string) => {
    const keywords = keywordsByChannel.get(hit.channelId) ?? new Set<string>();
    keywords.add(keyword);
    keywordsByChannel.set(hit.channelId, keywords);
    if (country && !regionByChannel.has(hit.channelId)) regionByChannel.set(hit.channelId, country);
    if (hit.publishedAt) {
      const current = recentByChannel.get(hit.channelId);
      if (!current || hit.publishedAt > current) recentByChannel.set(hit.channelId, hit.publishedAt);
    }
    if (hit.videoId && !matchedByChannel.has(hit.channelId)) {
      matchedByChannel.set(hit.channelId, {
        videoId: hit.videoId,
        title: hit.videoTitle || hit.title,
        description: hit.description,
        publishedAt: hit.publishedAt,
      });
    }
  };

  const passesByQuery = query.passes ?? audienceSearchPasses(query.minSubscribers, query.maxSubscribers);
  let searchCalls = 0;
  const callBudget = query.searchCallBudget ?? Number.POSITIVE_INFINITY;
  const outOfCalls = () => searchCalls >= callBudget;

  for (const country of countries) {
    for (const keyword of query.keywords) {
      const terms = query.terms && query.terms.length > 0 ? query.terms : searchQueries(keyword, country);
      for (let termIndex = 0; termIndex < terms.length; termIndex += 1) {
        const term = terms[termIndex];
        const pageBudget = query.pagesPerTerm
          ?? (termIndex === 0 ? MAX_PAGES_PER_QUERY : ALIAS_PAGES_PER_QUERY);
        for (const pass of passesByQuery) {
          if (kept.length >= wanted || seen.size >= cap || outOfCalls()) break;
          let emptyPages = 0;
          let pageToken: string | undefined;
          for (let page = 0; page < pageBudget; page += 1) {
            if (await shouldStop()) break;
            if (kept.length >= wanted || seen.size >= cap || outOfCalls()) break;
            await report("searching");
            let result;
            try {
              searchCalls += 1;
              result = await client.search({
                query: term,
                type: pass.type,
                order: pass.order,
                regionCode: country || undefined,
                relevanceLanguage: query.language || searchLanguage(country),
                publishedAfter: pass.type === "video" ? publishedAfter : undefined,
                pageToken,
                maxResults: 50,
              });
            } catch (error) {
              if (error instanceof YouTubeApiError && (error.code === "QUOTA" || error.code === "RETRYABLE")) {
                logger.warn("discovery search page skipped", {
                  code: error.code,
                  message: error.message.slice(0, 200),
                });
                break;
              }
              throw error;
            }
            const fresh: string[] = [];
            /*
             * Topicality is read from the *page*, not from the ids we kept: a
             * page of channels already in the catalogue is still an answer to
             * the query, and treating it as an empty page stopped the scan on
             * page 1 — the only page a nightly repeat ever reached. The text
             * arrives with the search, so this costs no extra call.
             */
            let pageTopical = 0;
            for (const hit of result.items) {
              if (!hit.channelId) continue;
              if (topicTier({
                title: hit.videoTitle || hit.title,
                handle: null,
                description: hit.description,
                keywords: query.keywords,
              }) === "strong") pageTopical += 1;
              remember(hit, keyword, country);
              if (excluded.has(hit.channelId) || listedIds.has(hit.channelId) || seen.has(hit.channelId)) {
                duplicates += 1;
                continue;
              }
              listedIds.add(hit.channelId);
              fresh.push(hit.channelId);
            }
            if (fresh.length > 0) {
              let listed: YouTubeChannel[] = [];
              try {
                listed = await client.listChannels(fresh);
              } catch (error) {
                if (error instanceof YouTubeApiError && (error.code === "QUOTA" || error.code === "RETRYABLE")) {
                  logger.warn("discovery channel page skipped", {
                    code: error.code,
                    message: error.message.slice(0, 200),
                  });
                  break;
                }
                throw error;
              }
              const returned = new Set(listed.map((channel) => channel.id));
              filteredOut += fresh.filter((id) => !returned.has(id)).length;
              const pageStrong: DiscoveredChannel[] = [];
              for (const channel of listed) {
                if (isAutoTopicChannel(channel.title)) {
                  filteredOut += 1;
                  continue;
                }
                const maxSubscribers = Math.min(query.maxSubscribers ?? MAX_CREATOR_SUBSCRIBERS, MAX_CREATOR_SUBSCRIBERS);
                // Declared country required for every catalog (YouTube Data API and
                // Invidious). Invidious fills it from the About tab first; a channel
                // that still has none is dropped instead of stored empty.
                const countryOk =
                  Boolean(channel.country) && matchesDeclaredCountry(channel.country, query.countries);
                const inRange =
                  countryOk &&
                  matchesSubscriberRange(channel.subscriberVisibility, channel.subscriberCount, query.minSubscribers, maxSubscribers);
                const built = emptyDiscovery(channel, {
                  discoveryRegion: regionByChannel.get(channel.id) ?? null,
                  recentVideoPublishedAt: recentByChannel.get(channel.id) ?? null,
                  matchedKeywords: [...(keywordsByChannel.get(channel.id) ?? [])],
                });
                stampMatched(built);
                seedChannelContacts(built);
                const tier = topicTier({
                  title: built.title,
                  handle: built.customUrl,
                  description: built.description,
                  keywords: query.keywords,
                });
                if (!inRange) {
                  filteredOut += 1;
                  continue;
                }
                if (tier === "strong") pageStrong.push(built);
                else filteredOut += 1;
              }
              pageStrong.sort((left, right) => cheapScore(right, query.keywords) - cheapScore(left, query.keywords));
              let offset = 0;
              while (offset < pageStrong.length && kept.length < wanted && seen.size < cap) {
                const room = Math.min(pageStrong.length - offset, wanted - kept.length - pending.length, cap - seen.size);
                if (room <= 0) break;
                for (const channel of pageStrong.slice(offset, offset + room)) {
                  seen.add(channel.id);
                  pending.push(channel);
                }
                offset += room;
                if (kept.length + pending.length >= wanted || seen.size >= cap) await flushPending();
              }
            }
            if (pageTopical > 0) emptyPages = 0;
            else emptyPages += 1;
            pageToken = result.nextPageToken;
            if (emptyPages >= EMPTY_PAGE_LIMIT || !pageToken) break;
          }
        }
        if (kept.length >= wanted || seen.size >= cap || outOfCalls()) break;
      }
      if (kept.length >= wanted || seen.size >= cap || outOfCalls()) break;
    }
    if (kept.length >= wanted || seen.size >= cap || outOfCalls()) break;
  }

  await flushPending();

  kept.sort((left, right) => right.relevanceScore - left.relevanceScore);
  return { channels: kept, duplicates, filteredOut, candidateIds: seen.size };
}

function cheapScore(channel: DiscoveredChannel, keywords: string[]) {
  return searchRelevance({
    title: channel.title,
    handle: channel.customUrl,
    description: channel.description,
    keywords,
    hasEmail: channel.descriptionEmails.length > 0,
  });
}

function seedChannelContacts(channel: DiscoveredChannel) {
  const contacts = publicContactsFromDescriptions([
    { text: channel.description, sourceUrl: `https://www.youtube.com/channel/${channel.id}`, video: false },
  ]);
  channel.descriptionEmails = contacts.emails;
  channel.officialWebsiteUrl = contacts.website;
  channel.websiteEvidence = contacts.websiteEvidence;
  channel.instagramUrl = contacts.instagram;
  channel.twitterUrl = contacts.twitter;
  channel.tiktokUrl = contacts.tiktok;
}

export async function loadPublicChannelFields(
  client: CatalogClient,
  channels: YouTubeChannel[],
  matchedByChannel: Map<string, { videoId: string; title: string; description: string; publishedAt?: string }> = new Map(),
) {
  const discovered = channels.map((channel) =>
    emptyDiscovery(channel, { discoveryRegion: null, recentVideoPublishedAt: null, matchedKeywords: channel.keywords }),
  );
  await enrichActivity(client, discovered, matchedByChannel, () => false);
  return discovered;
}

function emptyDiscovery(
  channel: YouTubeChannel,
  extra: { discoveryRegion: string | null; recentVideoPublishedAt: string | null; matchedKeywords: string[] },
): DiscoveredChannel {
  return {
    ...channel,
    ...extra,
    lastActiveAt: null,
    averageViews: null,
    averageViewsMethod: AVERAGE_VIEWS_METHOD,
    matchedVideo: { title: null, url: null, views: null, publishedAt: null },
    relevanceScore: 0,
    instagramUrl: null,
    twitterUrl: null,
    tiktokUrl: null,
    officialWebsiteUrl: null,
    websiteEvidence: "No official website was found in the public descriptions returned by YouTube.",
    descriptionEmails: [],
  };
}

async function enrichActivity(
  client: CatalogClient,
  channels: DiscoveredChannel[],
  matchedByChannel: Map<string, { videoId: string; title: string; description: string; publishedAt?: string }>,
  shouldStop: () => boolean | Promise<boolean>,
) {
  const playlistVideos = new Map<string, string[]>();
  for (const channel of channels) {
    if (await shouldStop()) return;
    if (!channel.uploadsPlaylistId) continue;
    try {
      const items = await client.listUploads(channel.uploadsPlaylistId, 20);
      playlistVideos.set(channel.id, items.map((item) => item.videoId));
    } catch {
      playlistVideos.set(channel.id, []);
    }
  }

  const wanted = new Set<string>();
  for (const channel of channels) {
    for (const id of playlistVideos.get(channel.id) ?? []) wanted.add(id);
    const matched = matchedByChannel.get(channel.id);
    if (matched) wanted.add(matched.videoId);
  }
  const details = new Map<string, YouTubeVideoDetails>();
  const ids = [...wanted];
  for (let index = 0; index < ids.length; index += 50) {
    if (await shouldStop()) return;
    const batch = await client.listVideos(ids.slice(index, index + 50));
    for (const video of batch) details.set(video.id, video);
  }

  for (const channel of channels) {
    const uploadDetails = (playlistVideos.get(channel.id) ?? [])
      .map((id) => details.get(id))
      .filter((video): video is YouTubeVideoDetails => Boolean(video));
    const activity = await selectRecentPublicVideosWithFormat(uploadDetails, aspectReader(client));
    channel.averageViews = activity.averageViews;
    channel.recentTitles = activity.retained.map((video) => video.title);
    channel.lastActiveAt = activity.lastActiveAt;
    channel.recentVideoPublishedAt = activity.lastActiveAt ?? channel.recentVideoPublishedAt;
    channel.publishesLongForm = activity.publishesLongForm;
    channel.publishesShorts = activity.publishesShorts;

    const matched = matchedByChannel.get(channel.id);
    const matchedDetails = matched ? details.get(matched.videoId) : undefined;
    if (matched) {
      channel.matchedVideo = {
        title: matchedDetails?.title || matched.title || null,
        url: `https://www.youtube.com/watch?v=${matched.videoId}`,
        views: fitViewCount(matchedDetails?.viewCount ?? null),
        publishedAt: matchedDetails?.publishedAt ?? matched.publishedAt ?? null,
      };
    }

    const parts: Array<{ text: string; sourceUrl: string | null; video: boolean }> = [
      { text: channel.description, sourceUrl: `https://www.youtube.com/channel/${channel.id}`, video: false },
    ];
    if (matched) {
      parts.push({
        text: matchedDetails?.description ?? matched.description ?? "",
        sourceUrl: `https://www.youtube.com/watch?v=${matched.videoId}`,
        video: true,
      });
    }
    const retainedIds = new Set(activity.retained.map((video) => video.id));
    for (const video of uploadDetails) {
      if (!retainedIds.has(video.id) || video.id === matched?.videoId) continue;
      parts.push({
        text: video.description,
        sourceUrl: `https://www.youtube.com/watch?v=${video.id}`,
        video: true,
      });
    }
    const contacts = publicContactsFromDescriptions(parts);
    channel.descriptionEmails = contacts.emails;
    channel.officialWebsiteUrl = contacts.website;
    channel.websiteEvidence = contacts.websiteEvidence;
    channel.instagramUrl = contacts.instagram;
    channel.twitterUrl = contacts.twitter;
    channel.tiktokUrl = contacts.tiktok;
  }
}
