import { DISCOVERY_DOMAINS } from "@/lib/discovery-catalog";
import { channelUrlOf, storeHarvestedChannel } from "@/lib/creators/harvest-store";
import { resolveHarvestCountry } from "@/lib/creators/harvest-country";
import { hasUsableContact, probeContact } from "@/lib/creators/contact-probe";
import { prisma } from "@/lib/db";
import { ICP_MAX_SUBSCRIBERS, ICP_MIN_SUBSCRIBERS } from "@/lib/icp/audience";
import { JobCancelled, isCancelled, markRunning, throwIfCancelled } from "@/lib/jobs/progress";
import { enqueueProcessingJob, removeQueuedBullJob } from "@/lib/jobs/queue";
import { namedHarvestSlice, selectHarvestTarget, SLICE_COUNTRIES, type HarvestHistoryEntry } from "@/lib/jobs/harvest-slice";
import { createCallPacer } from "@/lib/jobs/harvest-pace";
import { mapPool } from "@/lib/icp/map-pool";
import { isStaleHarvestRun } from "@/lib/jobs/harvest-stale";
import { logger } from "@/lib/logger";
import type { HarvestLive } from "@/lib/jobs/harvest-live";
import type { EmailDiscoveryOutcome } from "@/lib/email/discovery";
import {
  YouTubeApiError,
  matchesDeclaredCountry,
  matchesSubscriberRange,
  type YouTubeChannel,
} from "@/lib/youtube/client";
import { isAutoTopicChannel } from "@/lib/youtube/discovery";
import { harvestSearchPasses } from "@/lib/youtube/audience";
import { distinctSearchPasses, harvestSearchPlan } from "@/lib/jobs/harvest-search-plan";
import { searchLanguage, searchTerms } from "@/lib/youtube/terms";
import { createInvidiousClient, invidiousInstance } from "@/lib/youtube/invidious";

/**
 * Continuous ICP harvest: search one taxonomy slice, keep the channels that fit
 * the catalog, write them straight to PostgreSQL.
 *
 * No CSV. The previous pipeline wrote a staged file and queued an import that
 * re-read it; the import then deleted the channels without a contact. Here the
 * contact is crawled before anything is written, so a channel is stored once —
 * complete — or not at all.
 *
 * The catalog is read through Invidious, so the YouTube Data API quota is never
 * spent. What bounds the run is the instance, not a quota: one search page, a
 * gap between calls, a channel budget, and a stop as soon as the instance asks
 * us to slow down (429 / 503).
 */

export const HARVEST_CRON = "*/30 * * * *";
/**
 * Search calls per run. One call is one page of results (Invidious returns 20
 * video rows), and a page holds only a handful of *distinct channels* — the same
 * creator usually publishes several of the twenty. Three calls therefore yielded
 * six candidates in SE and twelve in PT: a 20-call budget was never the limit of
 * a thin slice, the market was.
 *
 * A call is one request, so sixty calls cost about 15s at the paced rate below —
 * nothing against a 45-minute cap. `HARVEST_DRY_CALLS` still ends a slice that
 * has run out of channels long before the number is reached.
 */
export const HARVEST_PAGES_PER_RUN = 60;
/** Hard ceiling for a hand-written payload. */
export const HARVEST_MAX_PAGES = 200;
/**
 * Consecutive calls that add no new channel before the slice stops searching.
 * This is what makes a large page budget safe: a small market answers the same
 * handful of channels page after page, and the run leaves instead of reading
 * sixty pages of it.
 */
export const HARVEST_DRY_CALLS = 3;
/**
 * A page this thin means the query is being starved by the region, not answered:
 * SE returned 13 rows over three calls. Past that point the term is searched
 * worldwide and the country filter — which runs either way — decides.
 */
export const HARVEST_STARVED_PAGE_ITEMS = 5;
/**
 * Channels browsed and crawled in one run.
 *
 * Raised from 40 once the run became concurrent: the number is a *ceiling*, not
 * a target. A slice only reaches it when its market really holds that many
 * creators in the 5k–1M band — a broad niche in the US can, "modest fashion in
 * BE" cannot, and there the dry-stop ends the search at a few dozen.
 */
export const HARVEST_MAX_CANDIDATES = 1000;
/** A run stops itself here; the next tick picks another slice. */
export const HARVEST_MAX_RUN_MS = 45 * 60 * 1000;
/**
 * Minimum space between two call *starts*, shared by every worker.
 *
 * This is the number that decides how many channels a run can walk: three calls
 * per candidate (browse + up to two About reads), so 1000 candidates is 3000
 * calls, i.e. 12.5 minutes at 250 ms — see `harvestFloorSeconds`. A per-worker
 * pause cannot express that: eight workers × 600 ms would be a call every 75 ms.
 *
 * 250 ms is ~4 requests/s against the instance. Raise it (`HARVEST_CALL_GAP_MS`)
 * if the log shows 429 / 503 and the run keeps cooling down.
 */
export const HARVEST_CALL_GAP_MS = numberFromEnv("HARVEST_CALL_GAP_MS", 250);
/**
 * Candidates crawled at once. The browse and the About read are paced globally
 * above, so this only decides how many run *in flight*; the contact crawl of the
 * creators' own sites is per-host limited on its own (`DOMAIN_REQUEST_INTERVAL_MS`).
 */
export const HARVEST_CONCURRENCY = numberFromEnv("HARVEST_CONCURRENCY", 8);
/** After a 429 / 503, stay quiet this long before the next slice. */
export const HARVEST_COOLDOWN_MS = 20 * 60 * 1000;

function numberFromEnv(name: string, fallback: number) {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

/**
 * Markets the sweep visits. Large YouTube markets, ordered like the search
 * region list in `lib/icp/audience.ts`, so a run starts where inventory is
 * most useful. Every pair is visited before any pair is repeated.
 *
 * The nightly pool rotates on the same list (`SLICE_COUNTRIES`), so the two
 * never disagree about which markets the catalogue covers.
 */
export const HARVEST_COUNTRIES = SLICE_COUNTRIES;

const COOLDOWN_KEY = "harvestIcp.cooldownUntil";
/** Set by the operator from the dashboard. `"true"` stops the scheduler. */
const PAUSED_KEY = "harvestIcp.paused";
const PROGRESS_WRITE_MS = 2_000;

export type HarvestPayload = {
  harvest: true;
  domainId: string;
  country: string;
  pages: number;
  live?: HarvestLive;
};

export type { HarvestLive };

function readPayload(raw: unknown): HarvestPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Partial<HarvestPayload>;
  if (row.harvest !== true) return null;
  if (typeof row.domainId !== "string" || typeof row.country !== "string") return null;
  return {
    harvest: true,
    domainId: row.domainId,
    country: row.country,
    pages: Math.max(1, Math.min(HARVEST_MAX_PAGES, Number(row.pages) || HARVEST_PAGES_PER_RUN)),
  };
}

function isRetryable(error: unknown) {
  return error instanceof YouTubeApiError && error.code === "RETRYABLE";
}

export async function harvestCooldownUntil(): Promise<number> {
  const setting = await prisma.appSetting.findUnique({ where: { key: COOLDOWN_KEY } });
  const until = Date.parse(setting?.value ?? "");
  return Number.isFinite(until) ? until : 0;
}

/**
 * Lift the rate-limit cooldown. The cooldown protects the Invidious instance, so
 * only an operator decides it is over — after checking the instance answers.
 */
export async function clearHarvestCooldown(): Promise<void> {
  await prisma.appSetting.deleteMany({ where: { key: COOLDOWN_KEY } });
  logger.info("harvest cooldown cleared");
}

/** True when the operator paused the sweep from the dashboard. */
export async function isHarvestPaused(): Promise<boolean> {
  const setting = await prisma.appSetting.findUnique({ where: { key: PAUSED_KEY } });
  return setting?.value === "true";
}

export async function setHarvestPaused(paused: boolean): Promise<boolean> {
  const value = paused ? "true" : "false";
  await prisma.appSetting.upsert({
    where: { key: PAUSED_KEY },
    create: { key: PAUSED_KEY, value },
    update: { value },
  });
  logger.info("harvest pause changed", { paused });
  return paused;
}

async function startHarvestCooldown(now = new Date()) {
  const until = new Date(now.getTime() + HARVEST_COOLDOWN_MS).toISOString();
  await prisma.appSetting.upsert({
    where: { key: COOLDOWN_KEY },
    create: { key: COOLDOWN_KEY, value: until },
    update: { value: until },
  });
  logger.warn("harvest cooling down", { until, reason: "invidious rate limit" });
  return until;
}

/** Past slices, newest first. Only runs that reached the end count as read. */
async function harvestHistory(): Promise<HarvestHistoryEntry[]> {
  const jobs = await prisma.processingJob.findMany({
    where: {
      type: "HARVEST_ICP_CHANNELS",
      status: { in: ["COMPLETED", "PARTIALLY_COMPLETED"] },
    },
    orderBy: { createdAt: "desc" },
    take: 2000,
    select: { payload: true, createdAt: true },
  });
  return jobs.flatMap((job) => {
    const payload = readPayload(job.payload);
    if (!payload) return [];
    return [{ domainId: payload.domainId, country: payload.country, at: job.createdAt.getTime() }];
  });
}

export async function nextHarvestTarget() {
  return selectHarvestTarget({
    domains: DISCOVERY_DOMAINS,
    countries: HARVEST_COUNTRIES,
    history: await harvestHistory(),
  });
}

/**
 * Close the harvest runs a killed worker left behind.
 *
 * Without this, one rebuild during a run wedges the sweep for good: the row stays
 * `RUNNING`, BullMQ never retries it (`attempts: 1`), and every later tick — and
 * the Start button — reads "already queued or running". The row is marked
 * cancelled so the history still shows what happened.
 */
export async function recoverStaleHarvestRuns(now = new Date()): Promise<number> {
  const rows = await prisma.processingJob.findMany({
    where: { type: "HARVEST_ICP_CHANNELS", status: { in: ["QUEUED", "RUNNING"] } },
    select: { id: true, status: true, startedAt: true, createdAt: true, bullJobId: true },
  });
  const stale = rows.filter((row) => isStaleHarvestRun(row, HARVEST_MAX_RUN_MS, now));
  for (const row of stale) {
    await prisma.processingJob.update({
      where: { id: row.id },
      data: {
        status: "CANCELLED",
        completedAt: now,
        errorSummary: "Recovered: the worker stopped before this run finished.",
      },
    });
    await removeQueuedBullJob(row.bullJobId).catch(() => undefined);
  }
  if (stale.length > 0) logger.warn("harvest stale runs recovered", { count: stale.length });
  return stale.length;
}

/**
 * Why the sweep cannot take a slice right now, in a line a person can read.
 * Both the scheduler and the dashboard button go through this, so the reason a
 * run was not queued is never a guess.
 *
 * `ignorePause` is for a slice an operator named by hand. The pause switch stops
 * the *rotation* — the sweep that picks its own pair every half hour — and an
 * explicit "read this slice now" is not the rotation. The dashboard already
 * behaves this way: its Resume button lifts the pause, then queues. Naming a
 * slice does the same thing without changing the setting, so the sweep stays
 * parked afterwards. Every other gate still applies.
 */
export async function harvestBlockedReason(
  now = new Date(),
  options?: { ignorePause?: boolean },
): Promise<string | null> {
  if (!invidiousInstance(process.env.INVIDIOUS_INSTANCE)) {
    return "Invidious is not configured. Set INVIDIOUS_INSTANCE on the server and restart the worker.";
  }
  if (!options?.ignorePause && (await isHarvestPaused())) return "The harvest is paused.";
  const cooldown = await harvestCooldownUntil();
  if (cooldown > now.getTime()) {
    return `Cooling down after a rate limit until ${new Date(cooldown).toISOString()}.`;
  }

  const running = await prisma.processingJob.findFirst({
    where: { type: "HARVEST_ICP_CHANNELS", status: { in: ["QUEUED", "RUNNING"] } },
    select: { id: true },
  });
  if (running) return "A harvest run is already queued or running.";

  /* A person's search and an ICP match come first; the sweep waits one tick. */
  const busy = await prisma.processingJob.findFirst({
    where: {
      type: { in: ["DISCOVER_CREATORS", "MATCH_ICP_CHANNELS"] },
      status: { in: ["QUEUED", "RUNNING"] },
    },
    select: { id: true },
  });
  if (busy) return "A Discover or ICP match job is running; the harvest waits for it.";
  return null;
}

/**
 * Queue the next slice when the worker is free. Returns null when the harvest
 * cannot run now: no Invidious instance, a run in flight, a user search or an
 * ICP match in the way, or a cooldown after a rate limit.
 */
export async function ensureHarvestIcpJob(
  now = new Date(),
  /**
   * A slice named by hand, for a measurement run (`npm run harvest:icp --
   * --domain=… --country=…`). Omitted, the sweep takes the pair that waited
   * longest.
   */
  named?: { domainId: string; country: string },
): Promise<string | null> {
  /* A run the worker never finished must not block the sweep forever. */
  await recoverStaleHarvestRuns(now).catch((error) => {
    logger.warn("harvest stale recovery skipped", {
      message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
    });
  });
  /* A named pair is a person's request, not the rotation, so the pause switch
     does not stand in its way (see `harvestBlockedReason`). */
  if (await harvestBlockedReason(now, { ignorePause: Boolean(named) })) return null;

  const target = named
    ? namedHarvestSlice({
        domains: DISCOVERY_DOMAINS,
        countries: HARVEST_COUNTRIES,
        domainId: named.domainId,
        country: named.country,
      })
    : await nextHarvestTarget();
  if (!target) {
    /* A named pair the catalogue does not have is a typo, not a quiet "nothing
       to do": the CLI prints the shapes it accepts. */
    if (named) logger.warn("harvest named slice not found", named);
    return null;
  }

  const job = await prisma.processingJob.create({
    data: {
      type: "HARVEST_ICP_CHANNELS",
      name: `Harvest · ${target.domain.label} · ${target.country}`,
      payload: {
        harvest: true,
        domainId: target.domain.id,
        country: target.country,
        pages: HARVEST_PAGES_PER_RUN,
      } satisfies HarvestPayload,
      totalRecords: HARVEST_MAX_CANDIDATES,
    },
  });
  await enqueueProcessingJob(job.id);
  logger.info("harvest queued", {
    processingJobId: job.id,
    domain: target.domain.id,
    country: target.country,
  });
  return job.id;
}

export async function runHarvestIcp(jobId: string) {
  const job = await prisma.processingJob.findUnique({ where: { id: jobId } });
  if (!job) throw new Error("Harvest job is missing");
  if (!(await markRunning(jobId))) return;

  const payload = readPayload(job.payload);
  if (!payload) throw new Error("Harvest payload is missing its slice");

  const origin = invidiousInstance(process.env.INVIDIOUS_INSTANCE);
  if (!origin) {
    throw new Error(
      "INVIDIOUS_INSTANCE is missing. The continuous harvest reads the catalog through Invidious; set it in .env and restart the worker.",
    );
  }
  const client = createInvidiousClient(origin, createCallPacer(fetch, HARVEST_CALL_GAP_MS));
  const domain = DISCOVERY_DOMAINS.find((entry) => entry.id === payload.domainId) ?? DISCOVERY_DOMAINS[0]!;
  const country = payload.country;

  const live: HarvestLive = {
    phase: "search",
    checked: 0,
    total: 0,
    kept: 0,
    duplicates: 0,
    outOfBand: 0,
    missingCountry: 0,
    noContact: 0,
    stale: 0,
    errors: 0,
    countryFromContent: 0,
  };
  let lastWrite = 0;
  let rateLimited = false;
  /* Search progress is measured in calls spent, not candidates found: with a
     1000-channel ceiling, a found-count bar would sit near zero for minutes. */
  let callsUsed = 0;
  let plannedCalls = HARVEST_PAGES_PER_RUN;

  const publish = async (force = false) => {
    const now = Date.now();
    if (!force && now - lastWrite < PROGRESS_WRITE_MS) return;
    lastWrite = now;
    const total = Math.max(live.total, 1);
    const progress =
      live.phase === "search"
        ? Math.min(15, Math.round((callsUsed / Math.max(1, plannedCalls)) * 15))
        : Math.min(99, 15 + Math.round((live.checked / total) * 84));
    await prisma.processingJob.update({
      where: { id: jobId },
      data: {
        processedRecords: live.checked,
        totalRecords: total,
        progress,
        successCount: live.kept,
        failureCount: live.errors,
        duplicatesPrevented: live.duplicates,
        payload: { ...payload, live },
      },
    });
  };

  logger.info("harvest started", {
    jobId,
    domain: domain.id,
    country,
    pages: payload.pages,
    source: `invidious:${origin}`,
  });

  try {
    const existing = new Set(
      (await prisma.creator.findMany({ select: { youtubeChannelId: true } })).map(
        (row) => row.youtubeChannelId,
      ),
    );

    /** One pass over the search pages; the count guards the channel budget. */
    const candidates = new Map<string, number | null>();
    /* A few rejected counts, so the log says *how far* off the band was instead
       of only how many were rejected. */
    const rejectedCounts: number[] = [];
    let videosSeen = 0;
    /* Same two decisions Discover makes, so the two paths surface the same kind
       of channel: which pass suits a 5k–1M audience, and which local aliases the
       market searches with (`mode` in FR). A channel-name search would match
       shops called "… Streetwear" with 46 subscribers. */
    const passes = distinctSearchPasses(harvestSearchPasses(), Boolean(client.ignoresSearchOrder));
    const terms = searchTerms(domain.query, country);
    const language = searchLanguage(country);
    /* No `publishedAfter` here, deliberately.
       `publishedAfterIso` is the Discover window: it answers "what is worth
       showing now". Reusing it in the harvest made it filter the *search hits*
       instead, and Invidious ignores the date on its side, so the filter ran in
       `mapSearchHit` — twenty rows arrived and three survived. A measured slice
       spent thirteen calls, saw 39 videos, and stopped itself as dry; the six
       `missingCountry` and six `outOfBand` were all it ever got to look at.
       It also answered the wrong question: it dates a *video*, so a channel that
       published yesterday was dropped when the row the search returned was eight
       months old. The activity bar belongs to `qualifiesForStorage` /
       `isRecentlyActive`, which read the channel's own latest upload (six months,
       `ACTIVE_WINDOW_MONTHS`) and are the single source for both storage and
       matching. Searching the whole back catalogue and letting the channel read
       decide is the version that cannot disagree with the catalog. */
    const searches = harvestSearchPlan(terms, passes, payload.pages);
    /* Terms whose regional search answered with almost nothing. */
    const starved = new Set<string>();
    const pageTokens = new Map<string, string | undefined>();
    /* A market that keeps answering with channels we already have is finished:
       stop instead of reading the rest of the budget. */
    plannedCalls = searches.length;
    let dryCalls = 0;
    let dryStop = false;

    for (const search of searches) {
      await throwIfCancelled(jobId);
      const key = `${search.term}|${search.pass.type}|${search.pass.order ?? "relevance"}`;
      const regionCode = starved.has(search.term) ? undefined : country;
      let result;
      try {
        callsUsed += 1;
        result = await client.search({
          query: search.term,
          type: search.pass.type,
          order: search.pass.order,
          regionCode,
          relevanceLanguage: language,
          maxResults: 50,
          pageToken: pageTokens.get(key),
        });
      } catch (error) {
        if (isRetryable(error)) {
          rateLimited = true;
          logger.warn("harvest search rate limited", { jobId, term: search.term, type: search.pass.type });
          break;
        }
        throw error;
      }
      if (result.items.length < HARVEST_STARVED_PAGE_ITEMS) {
        /* Widening means a different result set, so its page 1 is not the page
           token already handed out by the regional search. */
        if (!starved.has(search.term)) {
          starved.add(search.term);
          for (const tokenKey of [...pageTokens.keys()]) {
            if (tokenKey.startsWith(`${search.term}|`)) pageTokens.delete(tokenKey);
          }
        }
      }

      const beforeCall = candidates.size;
      for (const item of result.items) {
        if (!item.channelId) continue;
        videosSeen += 1;
        if (candidates.has(item.channelId)) continue;
        if (existing.has(item.channelId)) {
          live.duplicates += 1;
          continue;
        }
        /* A channel hit carries its count; a video hit does not, so the band is
           checked after the browse below. */
        const known = item.subscriberCount ?? null;
        if (
          known != null &&
          !matchesSubscriberRange("PUBLIC", known, ICP_MIN_SUBSCRIBERS, ICP_MAX_SUBSCRIBERS)
        ) {
          live.outOfBand += 1;
          if (rejectedCounts.length < 10) rejectedCounts.push(known);
          continue;
        }
        candidates.set(item.channelId, known);
        if (candidates.size >= HARVEST_MAX_CANDIDATES) break;
      }
      dryCalls = candidates.size > beforeCall ? 0 : dryCalls + 1;

      live.total = candidates.size;
      live.phase = "enrich";
      await publish(true);

      if (rateLimited) break;
      pageTokens.set(key, result.nextPageToken);
      if (candidates.size >= HARVEST_MAX_CANDIDATES) break;
      if (dryCalls >= HARVEST_DRY_CALLS) {
        dryStop = true;
        break;
      }
    }

    const ids = [...candidates.keys()];
    logger.info("harvest search filtered", {
      jobId,
      query: domain.query,
      country,
      terms,
      passes,
      language,
      calls: callsUsed,
      plannedCalls: searches.length,
      dryStop,
      regionWidened: [...starved],
      videosSeen,
      uniqueChannels: ids.length,
      droppedOnHit: live.outOfBand,
      alreadyStored: live.duplicates,
      sampleRejectedSubscribers: rejectedCounts,
    });
    const startedAt = Date.now();
    let budgetExhausted = false;
    /* Shared by the workers: one rate limit or one cancellation stops the rest
       of the batch instead of letting seven more crawl into the same wall. */
    let stopEnrich = false;

    const enrichCandidate = async (id: string) => {
      if (stopEnrich) return;
      if (Date.now() - startedAt > HARVEST_MAX_RUN_MS) {
        budgetExhausted = true;
        stopEnrich = true;
        return;
      }
      await throwIfCancelled(jobId);

      let channel: YouTubeChannel | null = null;
      try {
        const [found] = await client.listChannels([id]);
        channel = found ?? null;
      } catch (error) {
        if (isRetryable(error)) {
          rateLimited = true;
          stopEnrich = true;
          logger.warn("harvest channel browse rate limited", { jobId, channelId: id });
          return;
        }
        live.errors += 1;
        logger.warn("harvest channel browse failed", {
          jobId,
          channelId: id,
          message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
        });
        live.checked += 1;
        await publish();
        return;
      }

      if (!channel || isAutoTopicChannel(channel.title)) {
        live.outOfBand += 1;
        live.checked += 1;
        logger.info("harvest candidate dropped", {
          jobId,
          channelId: id,
          reason: channel ? "auto-topic" : "no-channel",
          title: channel?.title ?? null,
        });
        await publish();
        return;
      }

      /* Same bar as Discover: PUBLIC count inside the band, then the market.
         About first; when it is unreadable or empty, the channel's own texts
         place it (`resolveHarvestCountry`), exactly like `matchesSearchCountry`. */
      if (
        !matchesSubscriberRange(
          channel.subscriberVisibility,
          channel.subscriberCount,
          ICP_MIN_SUBSCRIBERS,
          ICP_MAX_SUBSCRIBERS,
        )
      ) {
        live.outOfBand += 1;
        live.checked += 1;
        logger.info("harvest candidate dropped", {
          jobId,
          channelId: channel.id,
          reason: "subscriber-band",
          title: channel.title,
          subscribers: channel.subscriberCount,
          visibility: channel.subscriberVisibility,
        });
        await publish();
        return;
      }
      if (!matchesDeclaredCountry(channel.country, [country])) {
        const verdict = await resolveHarvestCountry(client, channel, country);
        if (!verdict.ok) {
          live.missingCountry += 1;
          live.checked += 1;
          logger.info("harvest candidate dropped", {
            jobId,
            channelId: channel.id,
            reason: "declared-country",
            title: channel.title,
            declared: verdict.declared,
            expected: country,
            inferredFromContent: verdict.inferred,
          });
          await publish();
          return;
        }
        live.countryFromContent += 1;
        logger.info("harvest country evidence", {
          jobId,
          channelId: channel.id,
          title: channel.title,
          declared: verdict.declared,
          inferred: verdict.inferred,
          evidence: verdict.evidence,
          language: verdict.language,
          expected: country,
        });
      }

      /* Contact first: nothing is written for a channel we cannot reach. */
      let outcome: EmailDiscoveryOutcome | null = null;
      try {
        outcome = await probeContact({
          description: channel.description || null,
          channelUrl: channelUrlOf(channel),
          channelName: channel.title,
          /* The About links were read beside the country, on a page the harvest
             already fetches. Without them a channel that keeps its site in the
             Links section is "no description" and the crawl has no page. */
          links: channel.links ?? [],
        });
      } catch (error) {
        logger.warn("harvest contact probe failed", {
          jobId,
          channelId: channel.id,
          message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
        });
      }

      if (!outcome || !hasUsableContact(outcome)) {
        live.noContact += 1;
        live.checked += 1;
        logger.info("harvest candidate dropped", {
          jobId,
          channelId: channel.id,
          reason: "no-contact",
          title: channel.title,
        });
        await publish();
        return;
      }

      try {
        const stored = await storeHarvestedChannel(
          { channel, outcome, region: country, keyword: domain.query },
          client,
        );
        if (stored.dropped === "stale") live.stale += 1;
        else if (stored.dropped || !stored.creatorId) live.noContact += 1;
        else live.kept += 1;
      } catch (error) {
        live.errors += 1;
        logger.warn("harvest store failed", {
          jobId,
          channelId: channel.id,
          message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
        });
      }
      live.checked += 1;
      await publish();
    };

    await mapPool(ids, HARVEST_CONCURRENCY, async (id) => {
      try {
        await enrichCandidate(id);
      } catch (error) {
        /* Cancellation or a fatal error: tell the other workers to leave their
           next candidate alone instead of filling the log with follow-ups. */
        stopEnrich = true;
        throw error;
      }
    });

    live.phase = "done";
    await publish(true);

    const cooldownUntil = rateLimited ? await startHarvestCooldown() : null;
    /* The counters, in one line: `0 kept` alone leaves a person unable to tell a
       thin query from an unreachable About page. */
    const funnel =
      `${live.kept} kept · ${live.checked} browsed · ` +
      `${live.outOfBand} outside 5k–1M · ${live.missingCountry} wrong country · ` +
      `${live.noContact} no contact · ${live.stale} no upload in the last 6 months · ` +
      `${live.duplicates} already in the catalog` +
      (live.countryFromContent > 0 ? ` · ${live.countryFromContent} country proven from its own content` : "");
    const message = rateLimited
      ? `Invidious asked us to slow down — next slice after ${new Date(cooldownUntil!).toISOString()}.`
      : budgetExhausted
        ? `Run budget reached with ${ids.length - live.checked} candidate(s) left for a later slice.`
        : `${domain.label} · ${country} — ${funnel}.`;

    await prisma.processingJob.update({
      where: { id: jobId },
      data: {
        status: rateLimited ? "PARTIALLY_COMPLETED" : "COMPLETED",
        progress: 100,
        processedRecords: live.checked,
        totalRecords: Math.max(live.total, 1),
        successCount: live.kept,
        failureCount: live.errors,
        duplicatesPrevented: live.duplicates,
        errorSummary: rateLimited ? message.slice(0, 800) : null,
        completedAt: new Date(),
        /* The counters belong to a run that finished clean too, so they live in
           the payload as well as in the rate-limit summary. */
        payload: { ...payload, live, summary: message.slice(0, 500) },
      },
    });
    logger.info("harvest completed", {
      jobId,
      domain: domain.id,
      country,
      kept: live.kept,
      checked: live.checked,
      noContact: live.noContact,
      outOfBand: live.outOfBand,
      missingCountry: live.missingCountry,
      errors: live.errors,
      rateLimited,
    });
  } catch (error) {
    if (error instanceof JobCancelled || (await isCancelled(jobId))) {
      /* Cancelling from Processing jobs leaves no summary; pausing from the
         dashboard does. Keep the one that is already there. */
      const current = await prisma.processingJob.findUnique({
        where: { id: jobId },
        select: { errorSummary: true },
      });
      await prisma.processingJob.updateMany({
        where: { id: jobId, status: { in: ["QUEUED", "RUNNING", "CANCELLED"] } },
        data: {
          status: "CANCELLED",
          completedAt: new Date(),
          errorSummary: current?.errorSummary ?? "Cancelled",
        },
      });
      logger.info("harvest cancelled", { jobId });
      return;
    }
    const message = error instanceof Error ? error.message : "ICP harvest failed.";
    logger.error("harvest failed", { jobId, message });
    await prisma.processingJob.update({
      where: { id: jobId },
      data: { status: "FAILED", errorSummary: message.slice(0, 800), completedAt: new Date() },
    });
    throw error;
  }
}
