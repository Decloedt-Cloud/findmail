import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { USABLE_CONTACT } from "@/lib/creators/contact";
import { ICP_MAX_SUBSCRIBERS, ICP_MIN_SUBSCRIBERS } from "@/lib/icp/audience";
import { selectCreatorsForIcp } from "@/lib/icp/select-creators";
import { embedText, EmbeddingModelMismatchError, EmbeddingProviderError } from "@/lib/icp/embed";
import { DOMAIN_NEIGHBORHOOD, MAX_DOMAIN_DISTANCE, nearestStoredCreatorIds, storedDomainCreatorIds } from "@/lib/icp/vector-search";
import { activeSince } from "@/lib/youtube/qualify";
import { isSpecificLanguageChoice, LANGUAGE_READ_VERSION } from "@/lib/youtube/spoken-language";
import { type DomainProfile } from "@/lib/icp/domain-types";

/**
 * A requested language keeps a channel whose stored language is that code,
 * or a regional variant (`en` covers `en-GB`). A channel not read with the
 * current rules is kept so YouTube can read it.
 */
export function languageReuseFilter(
  codes: string[],
  options?: { settled?: boolean },
): Prisma.CreatorWhereInput | null {
  const languages = codes
    .map((code) => code.trim().toLowerCase())
    .filter((code, index, list) => code.length > 0 && list.indexOf(code) === index);
  if (languages.length === 0 || !isSpecificLanguageChoice(languages)) return null;
  const spoken = languages.flatMap((code) => [
    { language: { equals: code, mode: "insensitive" as const } },
    { language: { startsWith: `${code},`, mode: "insensitive" as const } },
    { language: { endsWith: `,${code}`, mode: "insensitive" as const } },
    { language: { contains: `,${code},`, mode: "insensitive" as const } },
    { language: { startsWith: `${code}-`, mode: "insensitive" as const } },
    { language: { contains: `,${code}-`, mode: "insensitive" as const } },
  ]);
  if (options?.settled) {
    return {
      AND: [
        { OR: spoken },
        { languageCheckedAt: { not: null } },
        { languageReadVersion: { gte: LANGUAGE_READ_VERSION } },
      ],
    };
  }
  return {
    OR: [
      ...spoken,
      { languageCheckedAt: null },
      { languageReadVersion: { lt: LANGUAGE_READ_VERSION } },
    ],
  };
}

export function statedCountryClauses(codes: string[]): Prisma.CreatorWhereInput[] {
  return codes.flatMap((code) => [
    { contentCountries: { equals: code, mode: "insensitive" as const } },
    { contentCountries: { startsWith: `${code},`, mode: "insensitive" as const } },
    { contentCountries: { endsWith: `,${code}`, mode: "insensitive" as const } },
    { contentCountries: { contains: `,${code},`, mode: "insensitive" as const } },
  ]);
}

/** The model is the final domain gate. An empty choice means no channel fits. */
export function catalogCreatorIds(selected: string[], limit: number) {
  if (limit <= 0) return [];
  const kept: string[] = [];
  for (const id of selected) {
    if (!id || kept.includes(id)) continue;
    kept.push(id);
    if (kept.length >= limit) break;
  }
  return kept;
}

const GENERIC_TOPIC = new Set([
  "video", "videos", "youtube", "channel", "channels", "content", "creator", "creators",
  "subscribe", "audience", "people", "online", "business", "marketing", "digital", "social",
  "media", "brand", "brands", "review", "reviews", "lifestyle", "community", "world",
  "tips", "guide", "watch", "watching", "about", "their", "they", "have", "more", "best",
  "with", "from", "this", "that", "your", "pour", "avec", "dans", "cette", "vous",
  "the", "and", "for", "des", "les", "une", "qui", "que", "est", "par", "sur", "aux",
]);

/** Distinctive words of a topic. Shared glue ("video", "the", "pour") does not count. */
export function topicTokens(raw: string): string[] {
  return raw
    .toLowerCase()
    .split(/[^a-z0-9àâäéèêëïîôùûüç]+/i)
    .map((word) => word.trim())
    .filter((word) => word.length >= 4 && !GENERIC_TOPIC.has(word));
}

/**
 * A stored channel may be offered again only when its audience shares this site's
 * topic. One long distinctive word, or two shorter ones. Otherwise the catalog is
 * a list of whoever was saved last.
 */
export function sharesAdvertiserTopic(advertiser: string, channel: string): boolean {
  const wanted = new Set(topicTokens(advertiser));
  if (wanted.size === 0) return false;
  let hits = 0;
  for (const word of topicTokens(channel)) {
    if (!wanted.has(word)) continue;
    if (word.length >= 7) return true;
    hits += 1;
    if (hits >= 2) return true;
  }
  return false;
}

/** Higher when more distinctive words of the site appear on the channel. A long word counts double. */
export function topicOverlapScore(advertiser: string, channel: string): number {
  const wanted = new Set(topicTokens(advertiser));
  if (wanted.size === 0) return 0;
  const seen = new Set<string>();
  let score = 0;
  for (const word of topicTokens(channel)) {
    if (!wanted.has(word) || seen.has(word)) continue;
    seen.add(word);
    score += word.length >= 7 ? 2 : 1;
  }
  return score;
}

/** On-topic channels, strongest overlap first, cut to what one model call can read. */
export function rankChannelsForModel<T>(
  advertiser: string,
  channels: T[],
  topicOf: (channel: T) => string,
  limit: number,
): T[] {
  if (limit <= 0) return [];
  return channels
    .filter((channel) => sharesAdvertiserTopic(advertiser, topicOf(channel)))
    .map((channel) => ({ channel, score: topicOverlapScore(advertiser, topicOf(channel)) }))
    .sort((left, right) => right.score - left.score)
    .slice(0, limit)
    .map((row) => row.channel);
}

function textOf(value: unknown, out: string[], depth = 0) {
  if (depth > 5 || out.length > 40) return;
  if (typeof value === "string") {
    const text = value.trim();
    if (text) out.push(text);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) textOf(item, out, depth + 1);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const child of Object.values(value)) textOf(child, out, depth + 1);
}

/**
 * Text used to find stored channels. It is the advertiser domain, not the
 * campaign brief: a channel in that domain is eligible even when its latest
 * videos do not mention the offer.
 */
export function catalogQueryText(domain: DomainProfile): string {
  return [domain.label, domain.path.replace(/\//g, " "), ...domain.evidence]
    .map((part) => part.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n")
    .slice(0, 8000);
}

/** The site's topic, from the ICP snapshot and the searches written for it. */
export function advertiserTopicText(snapshot: unknown, searchQueries: string[]): string {
  const parts: string[] = [];
  if (snapshot && typeof snapshot === "object") {
    const record = snapshot as {
      matchingText?: unknown;
      icps?: unknown;
      offers?: unknown;
      request?: unknown;
    };
    textOf(record.matchingText, parts);
    textOf(record.icps, parts);
    textOf(record.offers, parts);
    textOf(record.request, parts);
  }
  textOf(searchQueries, parts);
  return parts.join(" ");
}

function channelTopicText(creator: {
  channelName: string;
  description: string | null;
  keywords: string[];
  channelIcp: unknown;
}): string {
  const icp: string[] = [];
  textOf(creator.channelIcp, icp);
  return [creator.channelName, creator.description, creator.keywords.join(" "), icp.join(" ")].filter(Boolean).join(" ");
}

/**
 * What the stored-channel stage contributed. Nothing here reports *why* it
 * contributed nothing: an unreachable index is logged once, where the cause is
 * still known, and the run continues on the live search.
 */
export type ReuseResult = {
  eligible: number;
  linked: number;
};

export async function reuseStoredCreators(input: {
  brandIcpId: string;
  brandName: string;
  snapshot: unknown;
  searchQueries: string[];
  advertiserDomain: DomainProfile;
  limit: number;
  countries?: string[];
  /** ISO 639-1 codes. Any non-empty list keeps channels that publish in one of them. */
  languages?: string[];
  /** ISO 639-1. A chosen language keeps channels that publish in it. */
  language?: string | null;
  /** Channels already proposed for another request of this onboarding. */
  excludeCreatorIds?: string[];
  /** Stop starting new domain-gate waves once this instant has passed. */
  deadlineAt?: number;
  /** Drops ids whose texts do not use the requested language. */
  confirmIds?: (ids: string[]) => Promise<string[]>;
  /** Only channels whose language was read at the current version. No YouTube call. */
  settledLanguage?: boolean;
  /** False once a newer search owns this profile. Links are not written. */
  stillCurrent?: () => Promise<boolean>;
}): Promise<ReuseResult> {
  if (input.limit <= 0) return { eligible: 0, linked: 0 };
  const requested = input.countries?.length ? input.countries : null;
  const excluded = input.excludeCreatorIds?.filter(Boolean) ?? [];
  const languageList = [...(input.languages ?? []), ...(input.language ? [input.language] : [])];
  const language = languageReuseFilter(languageList, { settled: input.settledLanguage === true });
  const creatorSelect = {
    id: true,
    channelName: true,
    description: true,
    keywords: true,
    channelIcp: true,
    channelDomain: true,
    recentPublicVideos: true,
  } as const;
  const onTopic = catalogQueryText(input.advertiserDomain) || advertiserTopicText(input.snapshot, input.searchQueries);
  let mode: "vector" | "domain" | "scan" = "scan";
  let farthest: number | null = null;
  let candidates: Array<{
    id: string;
    channelName: string;
    description: string | null;
    keywords: string[];
    channelIcp: unknown;
    channelDomain: unknown;
    recentPublicVideos: unknown;
  }> = [];
  if (onTopic.trim()) {
    try {
      const embedded = await embedText(onTopic);
      const nearest = await nearestStoredCreatorIds({
        vector: embedded.vector,
        model: embedded.model,
        countries: requested ?? [],
        languages: languageList,
        settledLanguage: input.settledLanguage === true,
        excludeCreatorIds: excluded,
        requireRecentActivity: true,
        maxDistance: MAX_DOMAIN_DISTANCE,
        limit: DOMAIN_NEIGHBORHOOD,
      });
      if (nearest.status === "hits") {
        mode = "vector";
        farthest = nearest.farthest;
        const rows = await prisma.creator.findMany({
          where: { id: { in: nearest.ids } },
          select: creatorSelect,
        });
        const order = new Map(nearest.ids.map((id, index) => [id, index]));
        candidates = rows.sort((left, right) => (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0));
      } else if (nearest.status === "none") {
        mode = "vector";
      } else if (nearest.status === "model-mismatch") {
        /* The catalog is not empty, it is in another embedding space. Scanning
           here would answer with a few keyword matches for a catalog of
           thousands — the exact result that looks like a strict classifier. */
        throw new EmbeddingModelMismatchError(
          "The stored vectors belong to another embedding model, so stored channels cannot be searched.",
          `${nearest.foreign} stored vector(s) belong to another model than ${embedded.model}`,
        );
      }
    } catch (error) {
      if (error instanceof EmbeddingProviderError || error instanceof EmbeddingModelMismatchError) {
        /* The catalog cannot be compared with this request: the provider is
           down, or its vectors live in another space. The keyword scan is not a
           substitute — it picks channels on shared words rather than meaning,
           and it drops short words like "ai" entirely. `channelDomain` already
           holds the classifier's own verdict, so that is the honest fallback. */
        logger.error("icp catalog reuse skipped", {
          brandIcpId: input.brandIcpId,
          reason: error.detail,
          message: error.message,
          fallback: "domain",
        });
        mode = "domain";
      } else {
        /* A pgvector failure is recoverable: the rows are readable in SQL, so the
           scan below is a real fallback and behaviour stays as it was. */
        logger.warn("icp vector search unavailable", {
          message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
        });
      }
    }
  }
  /* The catalog answers two different questions, and they are not alternatives:
     the vector asks "who reads like this brief", the stored taxonomy asks "who is
     already classified in this branch". Taking the vector alone dropped a
     151-channel branch — 100 of them active — because the embedding index returned
     24 rows, and the classified channels were never read. The distance is a guess;
     `channelDomain` is the classifier's own verdict. So both run, and the
     classified branch leads.
     `scan` stays exclusive: it is the last resort when neither meaning-based path
     is available, and its word overlap must not be mixed into a real answer. */
  let domainPool = 0;
  if (mode !== "scan") {
    /* Already classified in this domain, straight from the stored taxonomy — no
       embedding, no model call downstream for the confident ones. */
    const ids = await storedDomainCreatorIds({
      advertiserPath: input.advertiserDomain.path,
      countries: requested ?? [],
      languages: languageList,
      settledLanguage: input.settledLanguage === true,
      excludeCreatorIds: excluded,
      limit: DOMAIN_NEIGHBORHOOD,
    });
    domainPool = ids.length;
    if (ids.length > 0) {
      const rows = await prisma.creator.findMany({
        where: { id: { in: ids } },
        select: creatorSelect,
      });
      const order = new Map(ids.map((id, index) => [id, index]));
      const classified = rows.sort((left, right) => (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0));
      const seen = new Set(classified.map((creator) => creator.id));
      candidates = [...classified, ...candidates.filter((creator) => !seen.has(creator.id))];
    }
  }
  if (mode === "scan") {
    candidates = await prisma.creator.findMany({
      where: {
        hidden: false,
        ...(excluded.length ? { id: { notIn: excluded } } : {}),
        ...(requested
          ? {
              OR: [
                { country: { in: requested } },
                ...statedCountryClauses(requested),
              ],
            }
          : {}),
        ...(language ?? {}),
        subscriberVisibility: "PUBLIC",
        subscriberCount: { gte: ICP_MIN_SUBSCRIBERS, lte: ICP_MAX_SUBSCRIBERS },
        channelIcp: { not: Prisma.DbNull },
        lastActiveAt: { gte: activeSince() },
        AND: [USABLE_CONTACT],
      },
      select: creatorSelect,
    });
  }
  /* Only the word-overlap scan filters on shared vocabulary. The vector path and
     the domain fallback already answered on meaning, so re-checking their
     candidates against words would discard exactly what makes them better —
     an "AI tools" channel shares no long word with "artificial intelligence". */
  const matched = mode === "scan"
    ? candidates.filter((creator) => sharesAdvertiserTopic(onTopic, channelTopicText(creator)))
    : candidates;
  const ranked = mode === "scan"
    ? rankChannelsForModel(onTopic, matched, channelTopicText, DOMAIN_NEIGHBORHOOD)
    : matched;
  if (ranked.length === 0) {
    logger.info("icp catalog reuse", {
      brandIcpId: input.brandIcpId,
      mode,
      pool: candidates.length,
      poolDomain: domainPool,
      farthest,
      eligible: matched.length,
      sent: 0,
      selected: 0,
      linked: 0,
    });
    return { eligible: matched.length, linked: 0 };
  }

  // Language first: do not spend DeepSeek on channels that will fail the spoken filter.
  const languageReadyIds = input.confirmIds
    ? await input.confirmIds(ranked.map((creator) => creator.id))
    : ranked.map((creator) => creator.id);
  const languageReady = new Set(languageReadyIds);
  const domainCandidates = ranked.filter((creator) => languageReady.has(creator.id));
  if (domainCandidates.length === 0) {
    const linked = await prisma.icpChannelMatch.count({ where: { brandIcpId: input.brandIcpId } });
    return { eligible: matched.length, linked };
  }

  // Ask only for this batch's target. The selector still walks stored domains on
  // the whole neighborhood, then caps live DeepSeek reads to ~2× that target.
  const selection = await selectCreatorsForIcp({
    brandName: input.brandName,
    snapshot: input.snapshot,
    searchQueries: input.searchQueries,
    advertiserDomain: input.advertiserDomain,
    candidates: domainCandidates,
    limit: input.limit,
    deadlineAt: input.deadlineAt,
  });
  const ids = catalogCreatorIds(selection.creatorIds, input.limit);
  if (input.stillCurrent && !(await input.stillCurrent())) {
    const linked = await prisma.icpChannelMatch.count({ where: { brandIcpId: input.brandIcpId } });
    return { eligible: matched.length, linked };
  }
  if (ids.length === 0) {
    const linked = await prisma.icpChannelMatch.count({ where: { brandIcpId: input.brandIcpId } });
    logger.info("icp catalog reuse", {
      brandIcpId: input.brandIcpId,
      mode,
      pool: candidates.length,
      poolDomain: domainPool,
      farthest,
      eligible: matched.length,
      sent: domainCandidates.length,
      selected: 0,
      linked,
    });
    return { eligible: matched.length, linked };
  }
  const audits = new Map(selection.audits.map((audit) => [audit.classifier.creatorId, audit]));
  await prisma.icpChannelMatch.createMany({
    data: ids.flatMap((creatorId) => {
      const audit = audits.get(creatorId);
      return audit
        ? [{ brandIcpId: input.brandIcpId, creatorId, domainMatch: audit as unknown as Prisma.InputJsonValue }]
        : [];
    }),
    skipDuplicates: true,
  });
  const linked = await prisma.icpChannelMatch.count({ where: { brandIcpId: input.brandIcpId } });
  logger.info("icp catalog reuse", {
    brandIcpId: input.brandIcpId,
    mode,
    pool: candidates.length,
    poolDomain: domainPool,
    farthest,
    eligible: matched.length,
    sent: domainCandidates.length,
    selected: selection.creatorIds.length,
    linked,
  });
  return { eligible: matched.length, linked };
}
