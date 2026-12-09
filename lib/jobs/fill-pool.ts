import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { USABLE_CONTACT } from "@/lib/creators/contact";
import { DISCOVERY_DOMAINS } from "@/lib/discovery-catalog";
import { readChannelDomain } from "@/lib/icp/channel-domain";
import { domainRelationship } from "@/lib/icp/domain-taxonomy";
import { enqueueProcessingJob } from "@/lib/jobs/queue";
import { MAX_CREATOR_SUBSCRIBERS, MIN_CREATOR_SUBSCRIBERS } from "@/lib/constants";
import { topicTier } from "@/lib/youtube/discovery";
import { youtubeQuotaDayStart } from "@/lib/youtube/quota-day";
import type { YouTubeFetch } from "@/lib/youtube/client";
import { readCatalogSource } from "@/lib/youtube/catalog-source";
import { invidiousInstance } from "@/lib/youtube/invidious";
import { qualifiesForStorage } from "@/lib/youtube/qualify";
import { harvestSliceKey, SLICE_COUNTRIES } from "@/lib/jobs/harvest-slice";

/** One taxonomy domain in one market per tick, on the same clock as the 04:15 cleanup. */
export const FILL_CRON = "*/30 1-5 * * *";
export const FILL_RUN_UNITS = 800;
export const FILL_NIGHT_UNITS = 4000;
export const FILL_MAX_RESULTS = 10;
/**
 * Search calls one pool run may spend: the unit budget above, in `search.list`
 * calls. Explicit, so a slice stops cleanly instead of throwing QUOTA at the
 * ceiling and ending PARTIALLY_COMPLETED.
 */
/** One `search.list` call, in quota units. */
const SEARCH_UNITS = 100;
export const FILL_SEARCH_CALLS = Math.floor(FILL_RUN_UNITS / SEARCH_UNITS);

/** `search.list` calls a unit budget pays for, capped by one run's allowance. */
export function fillSearchCalls(budget: number) {
  return Math.max(0, Math.min(FILL_SEARCH_CALLS, Math.floor(Math.max(0, budget) / SEARCH_UNITS)));
}
/**
 * Pages read per wording. The pool rotates markets, so breadth across wordings
 * buys more than the eighth page of one query — the same lesson the harvest
 * learned (`harvest-search-plan.ts`).
 */
export const FILL_PAGES_PER_TERM = 2;
/** Gap between YouTube calls so a burst does not trip rateLimitExceeded. */
export const FILL_REQUEST_GAP_MS = 3000;
/** Manual searches: short gap between any calls, long gap between search.list calls. */
export const SEARCH_REQUEST_GAP_MS = 1000;
/** Invidious has no Data API quota. Matching only needs a short pause. */
export const INVIDIOUS_MATCH_GAP_MS = invidiousMatchGapFromEnv();

/**
 * The pause between two Invidious calls, in milliseconds.
 *
 * This value, not the instance, is what fixes the match's request rate: 500 ms
 * is 2 calls a second, and the instance answers in ~430 ms, so the pace sits just
 * above the latency and the next call leaves only after the previous reply —
 * reading several channels at once then buys nothing, because the rate is the
 * same. Lowering it is the only way the concurrent read actually overlaps
 * latency, so it is configurable: `INVIDIOUS_MATCH_GAP_MS=250` doubles the rate.
 * Keep the default conservative and raise the instance's `rate_limit` to match,
 * then watch `icp invidious limits` for `instanceThrottle`.
 */
function invidiousMatchGapFromEnv() {
  const raw = Number(process.env.INVIDIOUS_MATCH_GAP_MS);
  if (!Number.isFinite(raw) || raw < 50) return 500;
  return Math.min(raw, 5_000);
}
export const SEARCH_CALL_GAP_MS = 5000;
/** Nightly pool: same spacing, slower searches. */
export const FILL_SEARCH_CALL_GAP_MS = 6000;

const BUSY_JOBS = [
  "DISCOVER_CREATORS",
  "MATCH_ICP_CHANNELS",
  "PRUNE_INACTIVE_CHANNELS",
  "BUILD_ICP_CSV",
] as const;

/** One domain × one market. The pool reads the same slices as the harvest. */
export type FillNiche = {
  id: string;
  label: string;
  query: string;
  country: string;
  usable: number;
  lastFilledAt: number | null;
};

export function inFillWindow(now = new Date()) {
  const hour = now.getHours();
  return hour >= 1 && hour <= 5;
}

/** Start of the current night window. Before 01:00 this is yesterday's 01:00. */
export function fillWindowStart(now = new Date()) {
  const start = new Date(now);
  start.setHours(1, 0, 0, 0);
  if (now.getTime() < start.getTime()) start.setDate(start.getDate() - 1);
  return start;
}

export function fillRunBudget(tonightUsed: number, dailyRemaining: number) {
  const nightRoom = Math.max(0, FILL_NIGHT_UNITS - Math.max(0, tonightUsed));
  const room = Math.min(FILL_RUN_UNITS, nightRoom, Math.max(0, dailyRemaining));
  return room >= SEARCH_UNITS ? room : 0;
}

/**
 * Prefer the thinnest slice, then the one filled longest ago, then catalogue
 * order. A slice is one domain in one market: the previous version compared
 * domains only, so it kept picking the same US search night after night.
 */
export function selectFillNiche(niches: FillNiche[]) {
  if (niches.length === 0) return null;
  return [...niches].sort((left, right) => {
    if (left.usable !== right.usable) return left.usable - right.usable;
    const leftAt = left.lastFilledAt ?? 0;
    const rightAt = right.lastFilledAt ?? 0;
    if (leftAt !== rightAt) return leftAt - rightAt;
    const byDomain = left.id.localeCompare(right.id);
    if (byDomain !== 0) return byDomain;
    return left.country.localeCompare(right.country);
  })[0];
}

function fillPayloadDomainId(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const row = payload as { domainId?: unknown; nicheId?: unknown };
  if (typeof row.domainId === "string" && row.domainId.trim()) return row.domainId;
  if (typeof row.nicheId === "string" && row.nicheId.trim()) return row.nicheId;
  return null;
}

/**
 * Market of a past fill. Slices written before the pool rotated only carry
 * `countries: ["US"]`; reading the same field keeps their history usable.
 */
function fillPayloadCountry(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const row = payload as { country?: unknown; countries?: unknown };
  if (typeof row.country === "string" && row.country.trim()) return row.country.trim().toUpperCase();
  if (Array.isArray(row.countries)) {
    const first = row.countries[0];
    if (typeof first === "string" && first.trim()) return first.trim().toUpperCase();
  }
  return null;
}

/** Stored domain on the path (or its branch) counts; otherwise the discover query text. */
function creatorUsableForDomain(
  creator: {
    channelName: string;
    channelHandle: string | null;
    description: string | null;
    channelDomain: unknown;
  },
  domainId: string,
  query: string,
) {
  const stored = readChannelDomain(creator.channelDomain);
  if (stored) {
    const relation = domainRelationship(domainId, stored.path);
    if (relation === "same_domain" || relation === "direct_subdomain") return true;
  }
  return topicTier({
    title: creator.channelName,
    handle: creator.channelHandle,
    description: creator.description,
    keywords: [query],
  }) === "strong";
}

export function stoppedByRateLimit(messages: Array<string | null | undefined>) {
  return messages.some((message) => /rateLimit/i.test(message ?? ""));
}

/**
 * Spaces YouTube calls. `gapMs` applies between any two calls. `searchGapMs`
 * applies between two search.list calls, which cost 100 units and hit the
 * rate limit first.
 */
export function paceYouTubeFetch(
  fetchImpl: YouTubeFetch,
  gapMs = FILL_REQUEST_GAP_MS,
  searchGapMs = gapMs,
): YouTubeFetch {
  let lastAny = 0;
  let lastSearch = 0;
  return async (url, init) => {
    const now = Date.now();
    const isSearch = new URL(url).pathname.endsWith("/search");
    const waitAny = lastAny === 0 ? 0 : gapMs - (now - lastAny);
    const waitSearch = isSearch && lastSearch !== 0 ? searchGapMs - (now - lastSearch) : 0;
    const wait = Math.max(waitAny, waitSearch);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    const sentAt = Date.now();
    lastAny = sentAt;
    if (isSearch) lastSearch = sentAt;
    return fetchImpl(url, init);
  };
}

/**
 * Same spacing as `paceYouTubeFetch`, with each slot reserved when the call is
 * made instead of measured from the last one.
 *
 * `paceYouTubeFetch` computes its wait from `lastAny`, so callers that arrive in
 * the same tick all read the same timestamp and then fire together: harmless
 * while the caller loops sequentially, a burst of N the moment it does not. A
 * reserved slot keeps the request rate exactly what `gapMs` says while
 * concurrent calls overlap their latency — which is the only reason to read
 * several channels at once.
 */
export function paceReservedStarts(
  fetchImpl: YouTubeFetch,
  gapMs = FILL_REQUEST_GAP_MS,
  searchGapMs = gapMs,
): YouTubeFetch {
  let nextAny = 0;
  let nextSearch = 0;
  return async (url, init) => {
    const now = Date.now();
    const isSearch = new URL(url).pathname.endsWith("/search");
    const at = Math.max(now, nextAny, isSearch ? nextSearch : 0);
    nextAny = at + gapMs;
    if (isSearch) nextSearch = at + searchGapMs;
    if (at > now) await new Promise((resolve) => setTimeout(resolve, at - now));
    return fetchImpl(url, init);
  };
}

export function isFillPayload(payload: unknown): payload is { fill: true; nicheId?: string } {
  return Boolean(payload && typeof payload === "object" && (payload as { fill?: unknown }).fill === true);
}

export async function ensureFillPoolJob(now = new Date()) {
  if (!inFillWindow(now)) return null;
  const invidious = (await readCatalogSource()) === "invidious" ? invidiousInstance(process.env.INVIDIOUS_INSTANCE) : null;
  if (!process.env.YOUTUBE_API_KEY?.trim() && !invidious) {
    logger.error("creator pool was not queued", { message: "YOUTUBE_API_KEY is not configured" });
    return null;
  }

  const busy = await prisma.processingJob.findFirst({
    where: { type: { in: [...BUSY_JOBS] }, status: { in: ["QUEUED", "RUNNING"] } },
    select: { id: true, type: true },
  });
  if (busy) {
    logger.info("creator pool skipped", { reason: "busy", jobType: busy.type });
    return null;
  }

  const windowStart = fillWindowStart(now);
  const [usage, tonight, limited] = await Promise.all([
    prisma.apiUsage.aggregate({
      _sum: { units: true },
      where: { provider: "youtube", createdAt: { gte: youtubeQuotaDayStart(now) } },
    }),
    prisma.searchJob.findMany({
      where: {
        createdAt: { gte: windowStart },
        processingJob: { is: { payload: { path: ["fill"], equals: true } } },
      },
      select: { quotaUsed: true, errorSummary: true },
    }),
    prisma.apiUsage.findFirst({
      where: {
        provider: "youtube",
        success: false,
        createdAt: { gte: windowStart },
        message: { contains: "rateLimit", mode: "insensitive" },
      },
      select: { id: true },
    }),
  ]);

  if (!invidious && (limited || stoppedByRateLimit(tonight.map((job) => job.errorSummary)))) {
    logger.info("creator pool skipped", { reason: "rate-limit" });
    return null;
  }

  const daily = Number(process.env.YOUTUBE_DAILY_QUOTA || 10000);
  const consumed = usage._sum.units ?? 0;
  const tonightUsed = tonight.reduce((sum, job) => sum + job.quotaUsed, 0);
  const budget = fillRunBudget(tonightUsed, daily - consumed);
  if (!invidious && budget <= 0) {
    logger.info("creator pool skipped", { reason: "budget", tonightUsed, dailyRemaining: daily - consumed });
    return null;
  }

  const niche = selectFillNiche(await fillNicheStock());
  if (!niche) return null;

  const name = `Pool · ${niche.label} · ${niche.country}`;
  const payload = {
    fill: true,
    domainId: niche.id,
    nicheId: niche.id,
    country: niche.country,
    keywords: [niche.query],
    countries: [niche.country],
    minSubscribers: MIN_CREATOR_SUBSCRIBERS,
    maxSubscribers: MAX_CREATOR_SUBSCRIBERS,
    maxResults: FILL_MAX_RESULTS,
  };
  const job = await prisma.processingJob.create({
    data: {
      type: "DISCOVER_CREATORS",
      name,
      payload,
      totalRecords: FILL_MAX_RESULTS,
    },
  });
  await prisma.searchJob.create({
    data: {
      name,
      keywords: payload.keywords,
      countries: payload.countries,
      minSubscribers: payload.minSubscribers,
      maxSubscribers: payload.maxSubscribers,
      maxResults: payload.maxResults,
      processingJobId: job.id,
    },
  });
  await enqueueProcessingJob(job.id);
  logger.info("creator pool queued", {
    processingJobId: job.id,
    domain: niche.id,
    country: niche.country,
    usable: niche.usable,
    budget,
  });
  return job.id;
}

/**
 * Stock of every slice — one domain in one market.
 *
 * A creator is counted in the market it is stored under, once per domain it
 * fits. The pool then reads the thinnest slice, which is both the domain that
 * needs filling and the market that has not been searched for it.
 */
async function fillNicheStock(): Promise<FillNiche[]> {
  const creators = await prisma.creator.findMany({
    where: {
      hidden: false,
      country: { in: [...SLICE_COUNTRIES] },
      subscriberVisibility: "PUBLIC",
      subscriberCount: { gte: MIN_CREATOR_SUBSCRIBERS, lte: MAX_CREATOR_SUBSCRIBERS },
      channelIcp: { not: Prisma.DbNull },
      lastActiveAt: { not: null },
      averageViews: { not: null },
      AND: [USABLE_CONTACT],
    },
    select: {
      channelName: true,
      channelHandle: true,
      description: true,
      channelDomain: true,
      country: true,
      subscriberCount: true,
      subscriberVisibility: true,
      averageViews: true,
      lastActiveAt: true,
    },
  });
  const usable = creators.filter((creator) =>
    qualifiesForStorage({
      lastActiveAt: creator.lastActiveAt,
      subscriberCount: creator.subscriberCount,
      subscriberVisibility: creator.subscriberVisibility,
      averageViews: creator.averageViews,
    }),
  );
  const stock = new Map<string, number>();
  for (const creator of usable) {
    const country = (creator.country ?? "").toUpperCase();
    if (!country) continue;
    for (const domain of DISCOVERY_DOMAINS) {
      if (!creatorUsableForDomain(creator, domain.id, domain.query)) continue;
      const key = harvestSliceKey(domain.id, country);
      stock.set(key, (stock.get(key) ?? 0) + 1);
    }
  }
  const history = await prisma.processingJob.findMany({
    where: { payload: { path: ["fill"], equals: true } },
    orderBy: { createdAt: "desc" },
    take: 500,
    select: { createdAt: true, payload: true },
  });
  const lastFilled = new Map<string, number>();
  for (const job of history) {
    const domainId = fillPayloadDomainId(job.payload);
    const country = fillPayloadCountry(job.payload);
    if (!domainId || !country) continue;
    const key = harvestSliceKey(domainId, country);
    if (lastFilled.has(key)) continue;
    lastFilled.set(key, job.createdAt.getTime());
  }
  return DISCOVERY_DOMAINS.flatMap((domain) =>
    SLICE_COUNTRIES.map((country) => {
      const key = harvestSliceKey(domain.id, country);
      return {
        id: domain.id,
        label: domain.label,
        query: domain.query,
        country,
        usable: stock.get(key) ?? 0,
        lastFilledAt: lastFilled.get(key) ?? null,
      };
    }),
  );
}
