import { Prisma } from "@prisma/client";
import { prisma, isMissingRelatedRecord } from "@/lib/db";
import { logger } from "@/lib/logger";
import {
  ICP_MAX_SUBSCRIBERS,
  ICP_MIN_SUBSCRIBERS,
  channelInRequestedRegion,
} from "@/lib/icp/audience";
import { icpSearchPasses } from "@/lib/icp/search-plan";
import { DISCOVERY_DOMAINS } from "@/lib/discovery-catalog";
import { discardCreatorIfUnreachable, hasPublicContact } from "@/lib/creators/contact";
import { ensureAdvertiserDomain } from "@/lib/icp/advertiser-domain";
import { attachPublicEmails, createEnrichmentReporter, storeSurplusChannels, writeMissingChannelIcps } from "@/lib/icp/enrich";
import { ensureChannelIcpBackfillJob } from "@/lib/jobs/channel-icp-backfill";
import { UnrecoverableError } from "bullmq";
import { searchQueriesForIcp } from "@/lib/icp/deepseek";
import { snapshotSearchLanguages } from "@/lib/icp/search-language";
import { confirmSpokenCreatorIds, enrichVideoDescriptions, resumeUnreadCreators, skipSettledCountryMisses, skipSettledLanguageMisses } from "@/lib/icp/confirm-spoken";
import { reuseStoredCreators } from "@/lib/icp/reuse";
import { earlierDeadline, startMatchClock, budgetLabel, liveGateCandidateTarget } from "@/lib/icp/match-clock";
import { createStepTimer } from "@/lib/icp/step-timer";
import { selectCreatorsForIcp } from "@/lib/icp/select-creators";
import { upsertMatchedChannel } from "@/lib/icp/store";
import { YouTubeApiError, createYouTubeClient, matchesSubscriberRange, type CatalogClient, type YouTubeChannel, type YouTubeVideoDetails } from "@/lib/youtube/client";
import { readCatalogSource } from "@/lib/youtube/catalog-source";
import { createInvidiousClient, invidiousInstance, InvidiousClient, INVIDIOUS_CHANNEL_CONCURRENCY } from "@/lib/youtube/invidious";
import { ReadBudgetExhausted } from "@/lib/youtube/read-deadline";
import { aspectReader, selectRecentPublicVideosWithFormat } from "@/lib/youtube/publish-format";
import { contentCountryList, readContentCountries, storedCountriesCover } from "@/lib/youtube/content-country";
import { channelLanguageRead, isSpecificLanguageChoice, storedLanguageCovers } from "@/lib/youtube/spoken-language";
import { icpSearchPausedUntil, youtubeQuotaDayStart } from "@/lib/youtube/quota-day";
import { isRecentlyActive } from "@/lib/youtube/qualify";
import { matchEvidenceView, type MatchEvidence } from "@/lib/icp/match-evidence";
import { INVIDIOUS_MATCH_GAP_MS, paceReservedStarts } from "@/lib/jobs/fill-pool";
import { isCancelled, JobCancelled, throwIfCancelled } from "@/lib/jobs/progress";
import type { RecentPublicVideoEvidence } from "@/lib/icp/domain-types";

/**
 * The canonical concepts a search runs on: the taxonomy query for the
 * advertiser's domain first — the market tables know its wording — then the
 * model's subdomains. All stay in English; `icpSearchPasses` translates them
 * per market and pairs each wording with the language it is written in.
 */
function icpConcepts(domainPath: string, domainLabel: string, fromModel: readonly string[]): string[] {
  const taxonomy = DISCOVERY_DOMAINS.find((row) => row.id === domainPath)?.query ?? domainLabel;
  const seen = new Set<string>();
  const concepts: string[] = [];
  for (const value of [taxonomy, ...fromModel]) {
    const clean = (value || "").replace(/\s+/g, " ").trim();
    const key = clean.toLowerCase();
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    concepts.push(clean);
  }
  return concepts;
}

/** A newer search retargets the profile. This run must not close that search. */
async function matchStillOwned(brandId: string, processingJobId: string) {
  const row = await prisma.brandIcp.findFirst({
    where: { id: brandId, processingJobId },
    select: { id: true },
  });
  return Boolean(row);
}

async function claimMatch(brandId: string, processingJobId: string) {
  const claimed = await prisma.brandIcp.updateMany({
    where: { id: brandId, processingJobId, status: { in: ["QUEUED", "RUNNING"] } },
    data: { status: "RUNNING", errorSummary: null },
  });
  return claimed.count > 0;
}

async function releaseSupersededJob(processingJobId: string) {
  await prisma.processingJob.updateMany({
    where: { id: processingJobId, status: { in: ["QUEUED", "RUNNING"] } },
    data: {
      status: "CANCELLED",
      completedAt: new Date(),
      errorSummary: "A newer search replaced this one.",
    },
  });
  logger.info("icp match superseded", { processingJobId });
}

export async function runMatchIcpChannels(processingJobId: string) {
  const brand = await prisma.brandIcp.findUnique({ where: { processingJobId } });
  if (!brand) throw new Error("ICP match is missing its saved profile.");
  if (brand.status === "COMPLETED" && brand.matchedChannelCount > 0) return;
  if (!(await claimMatch(brand.id, processingJobId))) {
    await releaseSupersededJob(processingJobId);
    return;
  }

  const pausedUntil = icpSearchPausedUntil();
  if (pausedUntil && Date.now() < pausedUntil.getTime()) {
    const message = `ICP matching is paused until ${pausedUntil.toISOString()} to stay within the YouTube daily search limit.`;
    await prisma.brandIcp.updateMany({
      where: { id: brand.id, processingJobId },
      data: { status: "FAILED", errorSummary: message },
    });
    await prisma.processingJob.update({
      where: { id: processingJobId },
      data: { status: "FAILED", errorSummary: message, completedAt: new Date() },
    });
    logger.warn("icp match paused", { brandIcpId: brand.id, pausedUntil: pausedUntil.toISOString() });
    return;
  }

  if (await isCancelled(processingJobId)) {
    await finishCancelledMatch(brand.id, processingJobId);
    return;
  }

  await prisma.processingJob.update({
    where: { id: processingJobId },
    data: { status: "RUNNING", startedAt: new Date(), progress: 10 },
  });
  if (await isCancelled(processingJobId)) {
    await finishCancelledMatch(brand.id, processingJobId);
    return;
  }

  const stop = () => throwIfCancelled(processingJobId);
  const stillCurrent = () => matchStillOwned(brand.id, processingJobId);
  /* One clock for the whole run: the step budgets below are sized per step and
     add up, so this is the only thing that bounds the wait the advertiser sees. */
  const clock = startMatchClock();
  const steps = createStepTimer(brand.id);

  try {
    if (!(await stillCurrent())) {
      await releaseSupersededJob(processingJobId);
      return;
    }
    await markSearchPhase(brand.id, processingJobId, "catalog");
    const advertiserDomain = await ensureAdvertiserDomain(brand);
    // Links created before domain audits existed are not valid in the strict pipeline.
    await prisma.icpChannelMatch.deleteMany({
      where: { brandIcpId: brand.id, domainMatch: { equals: Prisma.DbNull } },
    });
    const languages = snapshotSearchLanguages(brand.snapshot);
    const countries = snapshotCountries(brand.snapshot);
    const target = channelTarget(brand.snapshot);
    const requestId = snapshotRequestId(brand.snapshot);
    const alreadyProposed = requestId
      ? await creatorsProposedOnOtherRequests(brand.wayoOnboardingId, brand.id, requestId)
      : { creatorIds: [] as string[], youtubeChannelIds: new Set<string>() };
    /* A search again adds a batch behind the one this request already carries, so
       those channels are not candidates for it: they were already proposed. */
    const own = await prisma.icpChannelMatch.findMany({
      where: { brandIcpId: brand.id },
      select: { creatorId: true, creator: { select: { youtubeChannelId: true } } },
    });
    const linkedBefore = own.length;
    const excludedCreatorIds = [...new Set([...alreadyProposed.creatorIds, ...own.map((link) => link.creatorId)])];
    const skipChannelIds = new Set(alreadyProposed.youtubeChannelIds);
    for (const link of own) {
      if (link.creator.youtubeChannelId) skipChannelIds.add(link.creator.youtubeChannelId);
    }
    const catalogInput = {
      brandIcpId: brand.id,
      brandName: brand.brandName,
      snapshot: brand.snapshot,
      searchQueries: brand.searchQueries,
      advertiserDomain,
      countries,
      language: languages[0] ?? null,
      languages,
    };
    steps.lap("setup", { target, countries: countries.length });
    // Settled channels only. A full catalog match does not call YouTube.
    const settled = await reuseStoredCreators({
      ...catalogInput,
      limit: target,
      excludeCreatorIds: excludedCreatorIds,
      settledLanguage: true,
      stillCurrent,
      deadlineAt: clock.at,
    });
    if (!(await stillCurrent())) {
      await releaseSupersededJob(processingJobId);
      return;
    }
    let reused = Math.max(0, settled.linked - linkedBefore);
    let remaining = Math.max(0, target - reused);
    /* Bounded before it starts, not by the run deadline it can exhaust. */
    const catalogReadDeadline = earlierDeadline(Date.now() + CATALOG_READ_BUDGET_MS, clock.at);
    let resumed = 0;
    if (remaining > 0) {
      const catalogClient = await openMatchClient(countries.length > 0);
      /* The catalog phase's own clock, on the client itself: a stored channel is
         a channel page, an uploads page, a video batch and a comment call, and
         checking the deadline only between channels let the last one run past it
         (64.9 s against this 45 s budget). */
      catalogClient.setDeadline?.(catalogReadDeadline);
      const resumedIds = await resumeUnreadCreators(
        catalogClient,
        countries,
        languages,
        skipChannelIds,
        stop,
        remaining,
        catalogReadDeadline,
      );
      resumed = resumedIds.length;
      // The read only enriches candidates. The strict domain gate below owns every link.
      if (remaining > 0) {
        const linkedIds = await prisma.icpChannelMatch.findMany({
          where: { brandIcpId: brand.id },
          select: { creatorId: true },
        });
        const filled = await reuseStoredCreators({
          ...catalogInput,
          limit: remaining,
          excludeCreatorIds: [...new Set([...excludedCreatorIds, ...linkedIds.map((row) => row.creatorId)])],
          confirmIds: (ids) => confirmSpokenCreatorIds(catalogClient, ids, languages, stop, undefined, catalogReadDeadline),
          stillCurrent,
          deadlineAt: catalogReadDeadline,
        });
        reused = Math.max(0, filled.linked - linkedBefore);
        remaining = Math.max(0, target - reused);
      }
    }
    steps.lap("catalog", { reused, resumed });
    // A catalog that did not fill this batch has not answered the site. The next
    // search is written for this ICP. Reusing "whoever was stored last" is not a result.
    let queries = brand.searchQueries;
    let found: Awaited<ReturnType<typeof findAudienceChannels>> = {
      channels: [],
      unread: [],
      dropped: [],
      surplus: [],
      inspected: 0,
      quotaStopped: false,
      kept: 0,
      read: 0,
      evidence: new Map<string, MatchEvidence>(),
      readBudgetSpent: false,
      missed: { inactive: 0, language: 0, country: 0 },
      filtered: {
        missingCountry: 0,
        outsideRegion: 0,
        hiddenSubscribers: 0,
        belowMinimum: 0,
        aboveMaximum: 0,
      },
    };
    if (remaining > 0 && !clock.spent()) {
      if (!(await stillCurrent())) {
        await releaseSupersededJob(processingJobId);
        return;
      }
      await skipSettledLanguageMisses(skipChannelIds, languages);
      await skipSettledCountryMisses(skipChannelIds, countries);
      await markSearchPhase(brand.id, processingJobId, "writing");
      // The writer names the domain; the market tables translate it. Asking it for
      // one phrase per chosen language gave four random languages instead of the
      // markets the brief targets — see `icpSearchPasses`.
      const analyzed = await searchQueriesForIcp({
        brandName: brand.brandName,
        websiteUrl: brand.websiteUrl,
        snapshot: brand.snapshot,
        domain: advertiserDomain,
      });
      const concepts = icpConcepts(advertiserDomain.path, advertiserDomain.label, analyzed.queries);
      queries = concepts;
      await prisma.brandIcp.updateMany({
        where: { id: brand.id, processingJobId },
        data: { searchQueries: concepts, analysisNote: analyzed.note || null },
      });
      await markSearchPhase(brand.id, processingJobId, "youtube");
      steps.lap("writer", { queries: concepts.length });
      /* The domain gate keeps only a fraction of read channels, so the live read
         asks for a candidate pool above the matched target. The target still
         counts the channels linked after the gate, never the candidates read. */
      found = await findAudienceChannels(
        concepts,
        liveGateCandidateTarget(remaining, clock.at),
        countries,
        skipChannelIds,
        languages,
        stop,
        clock.at,
      );
    }
    steps.lap("youtube", {
      inspected: found.inspected,
      kept: found.kept,
      read: found.read,
      quotaStopped: found.quotaStopped,
      budgetSpent: found.readBudgetSpent,
    });
    if (reused === 0 && found.channels.length === 0) {
      if (found.quotaStopped) {
        throw new UnrecoverableError(
          "The daily YouTube quota was reached before a matching channel was found.",
        );
      }
      /* A run that kept nothing must still explain the 140 it looked at. Without
         these rows the job page said only "no match", and the reasons that
         matter most — the band, the country, the activity filter — survived
         nowhere but a log line nobody keeps. */
      await recordMatchEvidence(
        processingJobId,
        [...found.evidence.entries()].map(([channelId, row]) => ({
          channelId,
          name: row.name,
          kind: row.kind,
        })),
      );
      await completeMatchWithNoChannels({
        brandId: brand.id,
        processingJobId,
        inspected: found.inspected,
        note: emptyMatchNote(found, countries, clock.spent(), clock.budgetMs),
      });
      return;
    }

    const blocked = new Set(excludedCreatorIds);
    const freshCreators = [];
    const createdCandidateIds: string[] = [];
    /** Channel id → stored creator, so the job's record details link to the channel. */
    const creatorIdByChannel = new Map<string, string>();
    for (const channel of found.channels) {
      await stop();
      let saved;
      try {
        saved = await upsertMatchedChannel(
          channel.channel,
          channel.publishedAt,
          channel.averageViews,
          {
            publishesLongForm: channel.publishesLongForm,
            publishesShorts: channel.publishesShorts,
          },
          channel.searchRegion,
          channel.languageSettled,
          channel.contentCountries,
          channel.recentPublicVideos,
        );
      } catch (error) {
        // One channel that cannot be saved must not fail the whole search. It is skipped
        // and logged, so the other channels of this batch still reach the advertiser.
        logger.warn("icp channel skipped", {
          brandIcpId: brand.id,
          channelId: channel.channel.id,
          message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
        });
        continue;
      }
      const { creator, created } = saved;
      creatorIdByChannel.set(channel.channel.id, creator.id);
      if (blocked.has(creator.id)) continue;
      if (created) createdCandidateIds.push(creator.id);
      freshCreators.push(creator);
    }
    for (const channel of [...found.unread, ...found.dropped]) {
      await stop();
      try {
        const saved = await upsertMatchedChannel(
          channel.channel,
          channel.publishedAt,
          channel.averageViews,
          {
            publishesLongForm: channel.publishesLongForm,
            publishesShorts: channel.publishesShorts,
          },
          channel.searchRegion,
          channel.languageSettled,
          channel.contentCountries,
          channel.recentPublicVideos,
        );
        creatorIdByChannel.set(channel.channel.id, saved.creator.id);
        if (saved.created) createdCandidateIds.push(saved.creator.id);
      } catch (error) {
        logger.warn("icp unread channel skipped", {
          brandIcpId: brand.id,
          channelId: channel.channel.id,
          message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
        });
      }
    }
    /* Everything the search and the read already decided, written before the
       domain gate: a run that keeps nothing still has to explain the 140. */
    const gatedChannelIds = new Set(found.channels.map((row) => row.channel.id));
    await recordMatchEvidence(
      processingJobId,
      [...found.evidence.entries()]
        .filter(([channelId]) => !gatedChannelIds.has(channelId))
        .map(([channelId, row]) => ({
          channelId,
          name: row.name,
          kind: row.kind,
          creatorId: creatorIdByChannel.get(channelId) ?? null,
        })),
    );
    steps.lap("store", { candidates: freshCreators.length, created: createdCandidateIds.length });
    const freshSelection = await selectCreatorsForIcp({
      brandName: brand.brandName,
      snapshot: brand.snapshot,
      searchQueries: queries,
      advertiserDomain,
      candidates: freshCreators.map((creator) => ({
        id: creator.id,
        channelName: creator.channelName,
        description: creator.description,
        keywords: creator.keywords,
        channelIcp: creator.channelIcp,
        channelDomain: creator.channelDomain,
        recentPublicVideos: creator.recentPublicVideos,
      })),
      limit: remaining,
      deadlineAt: clock.at,
    });
    const selectedFresh = freshSelection.creatorIds;
    const deepseekSelected = selectedFresh.length;
    const selectedSet = new Set(selectedFresh);
    steps.lap("gate", {
      selected: selectedFresh.length,
      gateFailed: freshSelection.gateFailed,
      classified: freshSelection.classifiedIds.length,
    });
    /* The domain gate is the last cut, and the one that decides 3 out of 140.
       Every channel it saw is written with its verdict — and a channel the cap
       kept out of the model is not reported as a rejection. */
    const classified = new Set(freshSelection.classifiedIds);
    await recordMatchEvidence(
      processingJobId,
      freshCreators.map((creator) => ({
        channelId: creator.youtubeChannelId,
        name: creator.channelName,
        kind: selectedSet.has(creator.id)
          ? ("matched" as const)
          : classified.has(creator.id)
            ? ("not_domain_match" as const)
            : ("not_classified" as const),
        creatorId: creator.id,
      })),
    );
    const freshAudits = new Map(freshSelection.audits.map((audit) => [audit.classifier.creatorId, audit]));
    /* A gate that runs for a minute is long enough for the ICP backfill to
       discard a creator this run created — it has no contact yet, so the backfill
       removes it — and then this insert violates the foreign key and failed the
       whole match with 20 channels selected. One deleted row must cost that row,
       not the batch. */
    let lostToRace = 0;
    for (const creatorId of selectedFresh) {
      const audit = freshAudits.get(creatorId);
      if (!audit) continue;
      try {
        await prisma.icpChannelMatch.upsert({
          where: { brandIcpId_creatorId: { brandIcpId: brand.id, creatorId } },
          create: { brandIcpId: brand.id, creatorId, domainMatch: audit as unknown as Prisma.InputJsonValue },
          update: { domainMatch: audit as unknown as Prisma.InputJsonValue },
        });
      } catch (error) {
        if (!isMissingRelatedRecord(error)) throw error;
        lostToRace += 1;
      }
    }
    if (lostToRace > 0) {
      logger.warn("icp match link skipped", {
        brandIcpId: brand.id,
        processingJobId,
        gone: lostToRace,
        selected: selectedFresh.length,
      });
    }
    const orphanIds = freshSelection.gateFailed
      ? []
      : createdCandidateIds.filter((id) => !selectedSet.has(id));
    if (orphanIds.length > 0) {
      await prisma.jobItem.updateMany({ where: { creatorId: { in: orphanIds } }, data: { creatorId: null } });
      await prisma.creator.deleteMany({
        where: {
          id: { in: orphanIds },
          icpChannels: { none: {} },
        },
      });
    }

    const report = createEnrichmentReporter(brand.id, processingJobId);
    await attachPublicEmails({
      brandIcpId: brand.id,
      processingJobId,
      deadlineAt: clock.at,
      progress: { from: 0, to: 0.5 },
      report,
    });
    steps.lap("email");
    await writeMissingChannelIcps({
      brandIcpId: brand.id,
      processingJobId,
      deadlineAt: clock.at,
      progress: { from: 0.5, to: 1 },
      report,
      youtubeChannels: found.channels.map((row) => row.channel),
    });
    steps.lap("icp", { queued: found.channels.length });
    await pruneUnusableMatches(brand.id);
    /* New catalog rows from this run must not stay without contact or channel ICP.
       A gate that never answered leaves no verdict at all: those channels are kept
       for a later search and their profile is written by the backfill, exactly
       like the in-band surplus this run did not read. */
    if (!freshSelection.gateFailed) {
      for (const creatorId of createdCandidateIds) {
        /* A channel whose emails did not answer yet is not dead: its site is the
           crawl's next entry point, and the profile beside it is expensive. */
        await discardCreatorIfUnreachable(creatorId);
      }
    } else {
      logger.warn("icp domain gate unanswered", {
        brandIcpId: brand.id,
        processingJobId,
        candidates: freshCreators.length,
      });
      await ensureChannelIcpBackfillJob().catch((error) => {
        logger.warn("channel icp backfill not queued", {
          brandIcpId: brand.id,
          message: error instanceof Error ? error.message : "unknown",
        });
      });
    }
    /* The in-band channels this run never read stay in the catalog. They are not
       discarded: `runChannelIcpBackfill` writes their profile on a later tick,
       which is what lets a future search reuse them instead of searching again. */
    const surplusStored = await storeSurplusChannels(found.surplus.map((entry) => entry.channel));
    if (surplusStored > 0) {
      await ensureChannelIcpBackfillJob().catch((error) => {
        logger.warn("channel icp backfill not queued", {
          brandIcpId: brand.id,
          message: error instanceof Error ? error.message : "unknown",
        });
      });
    }

    steps.lap("prune");
    await stop();
    const channelCount = await prisma.icpChannelMatch.count({ where: { brandIcpId: brand.id } });
    if (channelCount === 0) {
      const noRelevance = deepseekSelected === 0 && selectedFresh.length === 0;
      await completeMatchWithNoChannels({
        brandId: brand.id,
        processingJobId,
        inspected: reused + found.inspected,
        note: freshSelection.gateFailed
          ? `The domain check did not answer, so ${freshCreators.length} channel(s) found by this search have no verdict yet. They stay in the catalog and are checked on a later search.`
          : noRelevance
            ? countries.length
              ? "No YouTube channel clearly matched this ICP in the requested countries."
              : "No YouTube channel clearly matched this ICP."
            : countries.length
              ? "Matching channels were found, but none had public contact details in the requested countries."
              : "Matching channels were found, but none had public contact details (email, Instagram, X, or TikTok).",
      });
      steps.done({
        channels: 0,
        target,
        reused,
        inspected: found.inspected,
        gateFailed: freshSelection.gateFailed,
        budgetMs: clock.budgetMs,
        overBudgetMs: Math.max(0, Date.now() - clock.at),
      });
      return;
    }
    /* The target counts links that survived the gate and the contact/ICP prune,
       not candidates read. A run below it is not a complete batch: saying so
       keeps the Findmail job page honest and lets "search again" pick up the
       rest instead of describing a finished list that stopped at 8 of 20. */
    const matchedThisRun = Math.max(0, channelCount - linkedBefore);
    const cutShort = matchedThisRun < target;
    const budgetHit = clock.spent();
    const shortMessage = cutShort
      ? budgetHit
        ? `The search stopped after ${budgetLabel(clock.budgetMs)} with ${matchedThisRun} of ${target} channel(s). Search again for the rest.`
        : `Found ${matchedThisRun} of ${target} matching channel(s). Search again for the rest.`
      : null;
    steps.done({
      channels: channelCount,
      matchedThisRun,
      target,
      reused,
      cutShort,
      budgetMs: clock.budgetMs,
      overBudgetMs: Math.max(0, Date.now() - clock.at),
    });
    await prisma.brandIcp.updateMany({
      where: { id: brand.id, processingJobId, status: "RUNNING" },
      data: {
        status: cutShort ? "PARTIALLY_COMPLETED" : "COMPLETED",
        matchedChannelCount: channelCount,
        errorSummary: shortMessage,
      },
    });
    await prisma.processingJob.updateMany({
      where: { id: processingJobId, status: "RUNNING" },
      data: {
        status: cutShort ? "PARTIALLY_COMPLETED" : "COMPLETED",
        progress: 100,
        totalRecords: reused + found.inspected,
        processedRecords: reused + found.inspected,
        successCount: channelCount,
        errorSummary: cutShort
          ? budgetHit
            ? `Stopped after ${budgetLabel(clock.budgetMs)} with ${matchedThisRun} of ${target} channel(s).`
            : `Found ${matchedThisRun} of ${target} matching channel(s).`
          : null,
        completedAt: new Date(),
      },
    });
  } catch (error) {
    if (error instanceof JobCancelled || await isCancelled(processingJobId)) {
      await finishCancelledMatch(brand.id, processingJobId);
      return;
    }
    const message = error instanceof Error ? error.message : "ICP matching failed.";
    logger.error("icp match failed", { brandIcpId: brand.id, message });
    await prisma.brandIcp.updateMany({
      where: { id: brand.id, processingJobId, status: { in: ["QUEUED", "RUNNING"] } },
      data: { status: "FAILED", errorSummary: message.slice(0, 800) },
    });
    await prisma.processingJob.update({
      where: { id: processingJobId },
      data: { status: "FAILED", errorSummary: message.slice(0, 800), completedAt: new Date() },
    });
    const quota = error instanceof YouTubeApiError && error.code === "QUOTA";
    if (quota || /quota/i.test(message)) throw new UnrecoverableError(message);
    throw error;
  }
}

const SEARCH_RESULTS = 50;
const CHANNEL_TARGET = 50;

function snapshotCountries(snapshot: unknown): string[] {
  const raw = snapshot && typeof snapshot === "object" ? (snapshot as { countries?: unknown }).countries : null;
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.flatMap((code) => {
    if (typeof code !== "string" || !/^[A-Za-z]{2}$/.test(code.trim())) return [];
    return [code.trim().toUpperCase()];
  }))];
}

function channelTarget(snapshot: unknown) {
  const raw = snapshot && typeof snapshot === "object" ? Number((snapshot as { maxChannels?: unknown }).maxChannels) : NaN;
  if (Number.isFinite(raw) && raw >= 1 && raw <= 50) return Math.floor(raw);
  return CHANNEL_TARGET;
}

/** Cancel wins over a later completion. The profile stays cancelled, not failed. */
async function finishCancelledMatch(brandId: string, processingJobId: string) {
  await prisma.brandIcp.updateMany({
    where: { id: brandId, processingJobId, status: { in: ["QUEUED", "RUNNING"] } },
    data: { status: "CANCELLED" },
  });
  await prisma.processingJob.updateMany({
    where: { id: processingJobId, status: { in: ["QUEUED", "RUNNING"] } },
    data: { status: "CANCELLED", cancelRequested: true, completedAt: new Date() },
  });
}

/**
 * Why an empty match is empty, in the words of the funnel that produced it.
 *
 * The screen used to show one fixed sentence — "no public channel between
 * 5,000 and 1,000,000 subscribers" — whatever the search did. That sentence is
 * true of two very different runs: one where the band rejected every hit, and
 * one where the band let them through and the per-channel reads (activity,
 * language) dropped them. The first repair is widening the search; the second
 * is reading the channels. A job that cannot tell them apart sends the reader
 * down the wrong path, so the counters are spelled out here.
 */
function emptyMatchNote(
  found: Awaited<ReturnType<typeof findAudienceChannels>>,
  countries: string[],
  /** The run's clock, not a step budget, is what ended it. */
  outOfTime = false,
  budgetMs = 0,
) {
  const where = countries.length ? ` in ${countries.join(", ")}` : "";
  /* A run cut short must not read as "the band rejected everything": nothing was
     inspected, so the counters below would all be zero and the sentence a lie. */
  if (outOfTime && found.inspected === 0) {
    return `The search stopped after ${budgetLabel(budgetMs)} before it could check any channel. Channels already found stay on this request.`;
  }
  const stopped = outOfTime ? `The search stopped after ${budgetLabel(budgetMs)}.` : "";
  if (found.kept === 0) {
    const filtered = found.filtered;
    const parts = [
      filtered.hiddenSubscribers ? `${filtered.hiddenSubscribers} with a hidden subscriber count` : "",
      filtered.belowMinimum ? `${filtered.belowMinimum} under ${ICP_MIN_SUBSCRIBERS}` : "",
      filtered.aboveMaximum ? `${filtered.aboveMaximum} over ${ICP_MAX_SUBSCRIBERS}` : "",
      filtered.missingCountry ? `${filtered.missingCountry} with no readable country` : "",
      filtered.outsideRegion ? `${filtered.outsideRegion} outside the requested countries` : "",
    ].filter(Boolean);
    return [
      stopped,
      `${found.inspected} search result(s)${where} inspected; none is a public channel between ${ICP_MIN_SUBSCRIBERS} and ${ICP_MAX_SUBSCRIBERS} subscribers.`,
      parts.length ? `Left out: ${parts.join(", ")}.` : "",
    ].filter(Boolean).join(" ");
  }
  /* Say a check ran only if it ran. When the read phase never reached a channel,
     "none passed the activity and language check" blamed 30 channels for a
     verdict nobody asked for — the job then read as a rejection when it was an
     unfinished phase. */
  const readAny = found.read > 0;
  return [
    stopped,
    readAny
      ? `${found.kept} channel(s)${where} were inside the subscriber band; none passed the activity and language check.`
      : `${found.kept} channel(s)${where} were inside the subscriber band, but the read phase never reached one of them, so none was checked.`,
    found.readBudgetSpent
      ? readAny
        ? `The channel read ran out of time after ${found.read} of them.`
        : "The channel read had no time left when the search ended."
      : "",
    found.missed.inactive ? `${found.missed.inactive} had no readable recent upload.` : "",
    found.missed.language ? `${found.missed.language} did not read as the requested language.` : "",
    found.missed.country ? `${found.missed.country} could not be placed in the requested countries.` : "",
    found.unread.length ? `${found.unread.length} could not be read.` : "",
  ].filter(Boolean).join(" ");
}

/** Empty match is a finished search, not a failed job. A new search needs a
 *  different country or language, or an explicit search again.
 *  A search again that finds nothing keeps the batch already on the request. */
async function completeMatchWithNoChannels(input: {
  brandId: string;
  processingJobId: string;
  inspected: number;
  note: string;
}) {
  if (await isCancelled(input.processingJobId)) {
    await finishCancelledMatch(input.brandId, input.processingJobId);
    return;
  }
  const kept = await prisma.icpChannelMatch.count({ where: { brandIcpId: input.brandId } });
  await prisma.brandIcp.updateMany({
    where: { id: input.brandId, processingJobId: input.processingJobId, status: "RUNNING" },
    data: {
      status: "COMPLETED",
      matchedChannelCount: kept,
      errorSummary: input.note.slice(0, 800),
    },
  });
  await prisma.processingJob.updateMany({
    where: { id: input.processingJobId, status: "RUNNING" },
    data: {
      status: "COMPLETED",
      progress: 100,
      totalRecords: input.inspected,
      processedRecords: input.inspected,
      successCount: kept,
      errorSummary: input.note.slice(0, 800),
      completedAt: new Date(),
    },
  });
}

/** Drop matches Wayo cannot propose: no usable contact, or no channel ICP.
 *  Creators left with no other match link are removed from the catalog when still unusable. */
async function pruneUnusableMatches(brandIcpId: string) {
  const matches = await prisma.icpChannelMatch.findMany({
    where: { brandIcpId },
    select: {
      id: true,
      creatorId: true,
      creator: {
        select: {
          id: true,
          channelIcp: true,
          instagramUrl: true,
          twitterUrl: true,
          tiktokUrl: true,
        emails: {
          where: {
            emailAddress: { not: "" },
            verificationStatus: { notIn: ["INVALID", "NOT_FOUND"] },
            /* Somebody else's inbox does not count as a contact, so the crawl
               still runs and may find the creator's own address. */
            isThirdParty: false,
          },
          select: { id: true },
          take: 1,
        },
        },
      },
    },
  });
  const dropped = matches.filter((match) => {
    const creator = match.creator;
    /* The strict bar on purpose. This drops a *link*, and a link excludes the
       channel from every later search of this brand (`own` in `runMatchIcpChannels`
       feeds `skipChannelIds`). A channel kept because its site might yield an
       address would be invisible to the advertiser and never offered again —
       worse than the row it was meant to save. The creator row itself stays:
       `discardCreatorIfUnreachable` keeps it on the broader `hasContactPath`,
       and a later search re-links it as soon as an address exists. */
    const reachable = hasPublicContact({
      instagramUrl: creator.instagramUrl,
      twitterUrl: creator.twitterUrl,
      tiktokUrl: creator.tiktokUrl,
      emailCount: creator.emails.length,
    });
    const hasIcp = creator.channelIcp != null;
    return !reachable || !hasIcp;
  });
  if (dropped.length === 0) return;

  await prisma.icpChannelMatch.deleteMany({ where: { id: { in: dropped.map((row) => row.id) } } });

  for (const creatorId of [...new Set(dropped.map((row) => row.creatorId))]) {
    const stillLinked = await prisma.icpChannelMatch.count({ where: { creatorId } });
    if (stillLinked > 0) continue;
    await discardCreatorIfUnreachable(creatorId);
  }
}

/**
 * Per-channel reasons for the job page. Without these the page could only say
 * "3 matched, 140 inspected" — the six different reasons behind those 137 were
 * counted in memory and thrown away, so nobody could tune the search.
 *
 * Capped and best effort: the run's matches are already stored, and a failed
 * diagnostic write must not turn a completed match into a failed job.
 */
const EVIDENCE_ROW_CAP = 200;

async function recordMatchEvidence(
  jobId: string,
  entries: Array<{
    channelId: string;
    name: string;
    kind: MatchEvidence["kind"];
    creatorId?: string | null;
  }>,
) {
  if (entries.length === 0) return;
  const rows = entries.slice(0, EVIDENCE_ROW_CAP).map((entry) => {
    const view = matchEvidenceView(entry.kind);
    return {
      jobId,
      externalKey: entry.channelId,
      creatorId: entry.creatorId ?? null,
      status: "COMPLETED" as const,
      attempts: 1,
      result: {
        outcome: view.outcome,
        reason: view.reason,
        input: { channelName: entry.name },
      } as Prisma.InputJsonValue,
    };
  });
  try {
    await prisma.jobItem.createMany({ data: rows, skipDuplicates: true });
  } catch (error) {
    logger.warn("icp match evidence skipped", {
      jobId,
      rows: rows.length,
      message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
    });
  }
}

function snapshotRequestId(snapshot: unknown) {  if (!snapshot || typeof snapshot !== "object") return "";
  const id = (snapshot as { requestId?: unknown }).requestId;
  return typeof id === "string" ? id : "";
}

/** Creators already proposed for a different request of this onboarding. */
async function creatorsProposedOnOtherRequests(onboardingId: string, brandIcpId: string, requestId: string) {
  const rows = await prisma.brandIcp.findMany({
    where: { wayoOnboardingId: onboardingId, id: { not: brandIcpId } },
    select: {
      snapshot: true,
      channels: { select: { creatorId: true, creator: { select: { youtubeChannelId: true } } } },
    },
  });
  const creatorIds: string[] = [];
  const youtubeChannelIds = new Set<string>();
  for (const row of rows) {
    const other = snapshotRequestId(row.snapshot);
    if (!other || other === requestId) continue;
    for (const link of row.channels) {
      creatorIds.push(link.creatorId);
      if (link.creator.youtubeChannelId) youtubeChannelIds.add(link.creator.youtubeChannelId);
    }
  }
  return { creatorIds: [...new Set(creatorIds)], youtubeChannelIds };
}

/**
 * Comment reads for the live match. One per channel, and a run-wide cap.
 *
 * Each `listCommentTexts` is a separate HTTP request on Invidious, and they are
 * sequential: thirty per channel made one channel cost ~31 requests, about 15 s
 * at the paced rate. Reading the thirty channels the band kept would have needed
 * ~930 requests, far past any budget — the read could not finish even with its
 * clock intact. The language signal does not need them: `channelLanguageRead`
 * counts titles and descriptions, and one text is enough to name a language. The
 * comment stays as a tiebreaker for a channel whose titles say nothing.
 */
const COMMENT_CALL_BUDGET = 30;
const CREATOR_COMMENT_VIDEOS = 1;
const UPLOAD_SAMPLE = 200;
/** Live Invidious/YouTube fill after the catalog. Beyond this the match finishes with what it has. */
const LIVE_SEARCH_BUDGET_MS = 90 * 1000;

/**
 * Budget for reading the channels the search kept: one uploads page each, then
 * the comments that carry the language signal.
 *
 * Separate from the search budget on purpose. One shared deadline made the read
 * inherit whatever the search left, and the search alone can spend the whole
 * 90 s — the logs show six pages over 86 s. With the budget already gone at the
 * first read, the uploads loop broke before fetching anything, no channel got a
 * publication date, and the activity filter then rejected every channel the band
 * had kept: an empty match that reads like "nothing in the band" while dozens
 * were in it.
 */
/**
 * Budget for the catalog read that finishes channels a previous search left
 * unread.
 *
 * It had no step budget at all: both calls were bounded only by the run
 * deadline, and one stored channel costs a channel read, an uploads page and up
 * to thirty comment calls — all sequential, all paced. Production showed it
 * spending 130 s of a 180 s run on eight channels that linked nothing, so the
 * live search then ran with 47 s left and the per-channel read got zero. Same
 * rule as the live read: its own clock, capped by the run's.
 */
const CATALOG_READ_BUDGET_MS = 45 * 1000;

const LIVE_READ_BUDGET_BASE_MS = 30 * 1000;
const LIVE_READ_BUDGET_PER_CHANNEL_MS = 3 * 1000;
const LIVE_READ_BUDGET_MAX_MS = 5 * 60 * 1000;

function readBudgetMs(channels: number) {
  return Math.min(
    LIVE_READ_BUDGET_MAX_MS,
    LIVE_READ_BUDGET_BASE_MS + LIVE_READ_BUDGET_PER_CHANNEL_MS * channels,
  );
}

async function openMatchClient(readCountry = true) {
  if ((await readCatalogSource()) === "invidious") {
    const origin = invidiousInstance(process.env.INVIDIOUS_INSTANCE);
    if (origin) {
      return createInvidiousClient(
        origin,
        paceReservedStarts(fetch, INVIDIOUS_MATCH_GAP_MS),
        undefined,
        { readCountry, channelConcurrency: INVIDIOUS_CHANNEL_CONCURRENCY },
      );
    }
  }
  const daily = Number(process.env.YOUTUBE_DAILY_QUOTA || 10000);
  const since = youtubeQuotaDayStart();
  const used = await prisma.apiUsage.aggregate({
    _sum: { units: true },
    where: { provider: "youtube", createdAt: { gte: since } },
  });
  let consumed = used._sum.units ?? 0;
  return createYouTubeClient(
    fetch,
    async (units, operation, success, message) => {
      consumed += units;
      await prisma.apiUsage.create({
        data: { provider: "youtube", operation, units, success, message: message?.slice(0, 300) },
      });
    },
    (units) => {
      if (consumed + units > daily) {
        throw new YouTubeApiError("The daily YouTube quota budget would be exceeded by the next request.", "QUOTA");
      }
    },
  );
}

/** One channel the subscriber band kept, plus what the read learns about it. */
type PoolEntry = {
  channel: YouTubeChannel;
  publishedAt: Date | null;
  averageViews: number | null;
  publishesLongForm: boolean | null;
  publishesShorts: boolean | null;
  searchRegion: string | null;
  languageSettled: boolean;
  languageOk: boolean;
  awaitContentCountry: boolean;
  contentCountries: string | null;
  textsReady: boolean;
  recentPublicVideos: RecentPublicVideoEvidence[];
};

async function findAudienceChannels(
  concepts: string[],
  target: number,
  countries: string[] = [],
  skipChannelIds: Set<string> = new Set(),
  languages: string[] = [],
  stop: () => Promise<void> = async () => {},
  /** The run's own deadline. It ends the search; the read phase keeps its own
   *  step budget, because activity and language come from it. */
  runDeadlineAt?: number,
) {
  const poolTarget = target * 3;
  const kept = new Map<string, PoolEntry>();
  const unplaced = new Map<string, PoolEntry>();
  let inspected = 0;
  /** One reason per channel, so the job page can say why 140 became 3. */
  const evidence = new Map<string, MatchEvidence>();
  const note = (id: string, name: string, kind: MatchEvidence["kind"]) => {
    evidence.set(id, { name, kind });
  };
  const filtered = {
    missingCountry: 0,
    outsideRegion: 0,
    hiddenSubscribers: 0,
    belowMinimum: 0,
    aboveMaximum: 0,
  };
  const searchClient = await openMatchClient(countries.length > 0);
  let quotaStopped = false;
  let liveBudgetSpent = false;
  const liveDeadline = earlierDeadline(Date.now() + LIVE_SEARCH_BUDGET_MS, runDeadlineAt);
  /* The client answers to the search clock while the search runs; the read phase
     moves it to its own deadline below, once the search is over. */
  searchClient.setDeadline?.(liveDeadline);
  /* One pass per market: its wording, its language, its `regionCode`. A single
     pass can afford a second page; several markets share the same search budget. */
  const passes = icpSearchPasses({
    concepts,
    countries,
    fallbackLanguage: languages.find((code) => Boolean(code)) ?? null,
  });
  const maxPages = passes.length === 1 ? 2 : 1;
  const liveOver = () => {
    if (Date.now() < liveDeadline) return false;
    if (!liveBudgetSpent) {
      liveBudgetSpent = true;
      logger.warn("icp live search budget spent", { inspected, kept: kept.size });
    }
    return true;
  };
  for (const pass of passes) {
    const regionCode = pass.country ?? undefined;
    const relevanceLanguage = pass.language ?? undefined;
    if (kept.size >= poolTarget || quotaStopped || liveOver()) break;
    for (const query of pass.phrases) {
      if (kept.size >= poolTarget || quotaStopped || liveOver()) break;
      await stop();
      let pageToken: string | undefined;
      for (let pageIndex = 0; pageIndex < maxPages && kept.size < poolTarget; pageIndex += 1) {
        if (liveOver()) break;
        await stop();
        let page;
        try {
          page = await searchClient.search({
            query,
            type: "channel",
            order: "relevance",
            maxResults: SEARCH_RESULTS,
            regionCode,
            relevanceLanguage: relevanceLanguage || undefined,
            pageToken,
          });
        } catch (error) {
          if (error instanceof JobCancelled) throw error;
          /* The search clock ran out inside a request instead of between two of
             them. Same answer as the between-requests check: stop filling. */
          if (error instanceof ReadBudgetExhausted) {
            liveBudgetSpent = true;
            break;
          }
          if (error instanceof YouTubeApiError && (error.code === "QUOTA" || error.code === "RETRYABLE")) {
            // Invidious 500/timeout: stop the live fill. The catalog links already written stay.
            quotaStopped = true;
            logger.warn("icp live search stopped", {
              code: error.code,
              message: error.message.slice(0, 300),
            });
            break;
          }
          throw error;
        }
        pageToken = page.nextPageToken;
        const fresh = [...new Set(page.items.map((item) => item.channelId).filter(Boolean))];
        inspected += fresh.length;
        if (fresh.length > 0) {
          /* Invidious has no batch channel endpoint: `listChannels` is one request
             per channel, each paced `INVIDIOUS_MATCH_GAP_MS` apart, plus a second
             request to read the declared country. Browsing a hit only to reject it
             on a count the search row already carries is the search's whole cost —
             six pages, ~14 s each, and the 90 s budget gone before one channel
             could be read. A hit clearly outside the band, or already proposed, is
             counted here and never browsed. A null count is unknown: still browsed. */
          const byId = new Map(page.items.map((item) => [item.channelId, item] as const));
          const label = (id: string) => byId.get(id)?.title || id;
          const toLoad = fresh.filter((id) => {
            if (skipChannelIds.has(id)) {
              note(id, label(id), "already_proposed");
              return false;
            }
            const count = byId.get(id)?.subscriberCount ?? null;
            if (count == null) return true;
            if (count < ICP_MIN_SUBSCRIBERS) {
              filtered.belowMinimum += 1;
              note(id, label(id), "below_minimum");
              return false;
            }
            if (count > ICP_MAX_SUBSCRIBERS) {
              filtered.aboveMaximum += 1;
              note(id, label(id), "above_maximum");
              return false;
            }
            return true;
          });
          let channels: YouTubeChannel[] = [];
          if (toLoad.length > 0) {
            try {
              channels = await loadChannels(toLoad, searchClient);
            } catch (error) {
              if (error instanceof JobCancelled) throw error;
              if (error instanceof ReadBudgetExhausted) {
                liveBudgetSpent = true;
                break;
              }
              if (error instanceof YouTubeApiError && (error.code === "QUOTA" || error.code === "RETRYABLE")) {
                quotaStopped = true;
                logger.warn("icp live channel load stopped", {
                  code: error.code,
                  message: error.message.slice(0, 300),
                });
                break;
              }
              throw error;
            }
          }
          for (const channel of channels) {
            const declaredMatch = countries.length === 0 || channelInRequestedRegion(channel.country, countries);
            const inBand = matchesSubscriberRange(
              channel.subscriberVisibility,
              channel.subscriberCount,
              ICP_MIN_SUBSCRIBERS,
              ICP_MAX_SUBSCRIBERS,
            );
            const strict = declaredMatch && inBand;
            if (strict) {
              note(channel.id, channel.title, "in_band");
              kept.set(channel.id, {
                channel,
                publishedAt: null,
                averageViews: null,
                publishesLongForm: null,
                publishesShorts: null,
                searchRegion: null,
                languageSettled: false,
                languageOk: false,
                awaitContentCountry: false,
                contentCountries: null,
                textsReady: false,
                recentPublicVideos: [],
              });
            } else if (
              inBand
              && !declaredMatch
              && unplaced.size < 12
              && !unplaced.has(channel.id)
            ) {
              note(channel.id, channel.title, "in_band");
              unplaced.set(channel.id, {
                channel,
                publishedAt: null,
                averageViews: null,
                publishesLongForm: null,
                publishesShorts: null,
                searchRegion: null,
                languageSettled: false,
                languageOk: false,
                awaitContentCountry: true,
                contentCountries: null,
                textsReady: false,
                recentPublicVideos: [],
              });
            }
            /* The band first: a channel outside it is out for that reason whether
               or not its country is readable. Invidious has no country field at
               all, so testing country first labelled every rejection "no
               country" — 72 of 120 hits, with zero reported as out of band. */
            else if (channel.subscriberVisibility !== "PUBLIC" || channel.subscriberCount == null) {
              filtered.hiddenSubscribers += 1;
              note(channel.id, channel.title, "hidden_subscribers");
            } else if ((channel.subscriberCount ?? 0) < ICP_MIN_SUBSCRIBERS) {
              filtered.belowMinimum += 1;
              note(channel.id, channel.title, "below_minimum");
            } else if ((channel.subscriberCount ?? 0) > ICP_MAX_SUBSCRIBERS) {
              filtered.aboveMaximum += 1;
              note(channel.id, channel.title, "above_maximum");
            }
            /* Country only rejects when a country was actually requested. */
            else if (countries.length > 0 && !channel.country) {
              filtered.missingCountry += 1;
              note(channel.id, channel.title, "missing_country");
            } else {
              filtered.outsideRegion += 1;
              note(channel.id, channel.title, "outside_region");
            }
          }
          logger.info("icp channel filter", {
            regionCode: regionCode ?? null,
            searchResults: page.items.length,
            freshHits: fresh.length,
            browsed: toLoad.length,
            channelMetadata: channels.length,
            kept: kept.size,
            ...filtered,
          });
        }
        if (!pageToken) break;
      }
    }
  }
  /* How much of the search budget went to waiting on the instance, as opposed to
     reading channels. Only a run-wide count separates "our burst hit the
     instance's `rate_limit`" from "YouTube refused the instance": the per-attempt
     warn cannot, and the second is the one a private instance does not fix. */
  if (searchClient instanceof InvidiousClient) {
    const limits = searchClient.rateLimitStats();
    logger.info("icp invidious limits", {
      instanceThrottle: limits.instanceThrottle,
      upstreamRefused: limits.upstreamRefused,
      inspected,
      kept: kept.size,
      quotaStopped,
    });
  }
  const pool = isSpecificLanguageChoice(languages) ? target * 2 : target;
  /* Everything the search kept, in the order it kept it — the surplus included.
     It stays unread unless the first wave misses the target. */
  const ordered = [...kept.values()];
  const firstWave: PoolEntry[] = [...ordered.slice(0, pool), ...unplaced.values()];
  /* The read phase gets its own clock. `liveOver` belongs to the search, and a
     search that used its whole budget must not cancel the reads: the activity
     and language filters depend on them, so cancelling them rejects everything.
     This used to be capped by the run deadline, which is exactly that mistake:
     a search that spent 3 minutes left `readOver()` true immediately, so 0 of 30
     channels were read and all 30 were then reported as inactive. The read is
     bounded by its own step budget instead, so the overrun is a step, not the
     whole run. */
  const readDeadline = Date.now() + readBudgetMs(firstWave.length);
  /* The read is a separate phase with its own clock, so the client has to answer
     to that one now: each channel is several requests, and the deadline has to
     reach the last of them, not just the gap between two channels. */
  searchClient.setDeadline?.(readDeadline);
  let readBudgetSpent = false;
  const uploadIds = new Map<string, string[]>();
  /** Run-wide, not per wave: the comment reads are the scarce YouTube calls. */
  let commentCalls = 0;
  const readOver = () => {
    if (Date.now() < readDeadline) return false;
    if (!readBudgetSpent) {
      readBudgetSpent = true;
      logger.warn("icp live read budget spent", { queued: ordered.length + unplaced.size, read: uploadIds.size });
    }
    return true;
  };
  /** The four gates the read feeds, in the order a rejection is reported.
   *  A channel the read never reached has no verdict at all: it is `unread`, not
   *  `inactive`. Its `publishedAt` is still null because nothing was fetched, and
   *  reading that null as "no recent upload" blamed the channel for a phase that
   *  never ran — and counted the same channels as inactive, unread and
   *  "could not be read" at once. */
  const survivesRead = (entry: PoolEntry) => {
    if (!entry.textsReady) return "unread" as const;
    if (!isRecentlyActive(entry.publishedAt)) return "inactive" as const;
    if (!entry.languageOk) return "language" as const;
    if (entry.awaitContentCountry && countries.length > 0 && !storedCountriesCover(entry.contentCountries, countries)) {
      return "country" as const;
    }
    return "matched" as const;
  };
  const countMatches = (entries: PoolEntry[]) =>
    entries.filter((entry) => survivesRead(entry) === "matched").length;
  /** Reads one wave: the uploads, their stats, then the texts that carry activity and language. */
  const readEntries = async (entries: PoolEntry[]) => {
    for (const entry of entries) {
      if (quotaStopped || readOver()) break;
      await stop();
      const playlistId = entry.channel.uploadsPlaylistId;
      if (!playlistId) continue;
      try {
        const uploads = await searchClient.listUploads(playlistId, UPLOAD_SAMPLE);
        uploadIds.set(entry.channel.id, uploads.map((item) => item.videoId));
        const published = uploads[0]?.publishedAt;
        const date = published ? new Date(published) : null;
        if (date && !Number.isNaN(date.getTime())) entry.publishedAt = date;
      } catch (error) {
        if (error instanceof JobCancelled) throw error;
        /* The read clock ran out inside a request. The channel stays unread —
           `textsReady` is false — and the rest of the queue is not started. */
        if (error instanceof ReadBudgetExhausted) {
          readBudgetSpent = true;
          break;
        }
        if (error instanceof YouTubeApiError && (error.code === "QUOTA" || error.code === "RETRYABLE")) {
          quotaStopped = true;
          break;
        }
        logger.warn("icp latest video skipped", {
          channelId: entry.channel.id,
          message: error instanceof Error ? error.message : "unknown",
        });
      }
    }
    const details = new Map<string, YouTubeVideoDetails>();
    const videoIds = [...new Set(entries.flatMap((entry) => uploadIds.get(entry.channel.id) ?? []))];
    try {
      for (let index = 0; index < videoIds.length; index += 50) {
        if (quotaStopped || readOver()) break;
        await stop();
        const batch = await searchClient.listVideos(videoIds.slice(index, index + 50));
        for (const video of batch) details.set(video.id, video);
      }
    } catch (error) {
      if (error instanceof JobCancelled) throw error;
      if (error instanceof ReadBudgetExhausted) readBudgetSpent = true;
      else if (error instanceof YouTubeApiError && (error.code === "QUOTA" || error.code === "RETRYABLE")) quotaStopped = true;
      else logger.warn("icp video stats skipped", { message: error instanceof Error ? error.message : "unknown" });
    }
    for (const entry of entries) {
      await stop();
      /* Nothing left to spend: the entry would only make refused requests. The
         channels it covers stay unread, which is the honest verdict. */
      if (readOver()) break;
      let videos = (uploadIds.get(entry.channel.id) ?? [])
        .map((id) => details.get(id))
        .filter((video): video is YouTubeVideoDetails => Boolean(video));
      /* Titles first. The channel listing this came from carries no description,
         so a channel whose titles name no language has no signal until a few
         descriptions are read — and then the read also gives the domain gate
         something to classify on. */
      if (!channelLanguageRead(videos).language) {
        videos = await enrichVideoDescriptions(searchClient, videos, stop);
      }
      const activity = await selectRecentPublicVideosWithFormat(videos, aspectReader(searchClient));
      const videoById = new Map(videos.map((video) => [video.id, video]));
      entry.recentPublicVideos = activity.retained.flatMap((retained) => {
        const video = videoById.get(retained.id);
        return video ? [{
          id: video.id,
          title: video.title.slice(0, 300),
          description: video.description.slice(0, 800),
          publishedAt: video.publishedAt,
        }] : [];
      });
      if (activity.averageViews != null) entry.averageViews = activity.averageViews;
      entry.publishesLongForm = activity.publishesLongForm;
      entry.publishesShorts = activity.publishesShorts;
      const active = activity.lastActiveAt ? new Date(activity.lastActiveAt) : null;
      if (active && !Number.isNaN(active.getTime())) entry.publishedAt = active;
      const recentIds = new Set(activity.retained.map((video) => video.id));
      const posts = (recentIds.size > 0 ? videos.filter((video) => recentIds.has(video.id)) : videos).map((video) => ({
        id: video.id,
        title: video.title,
        description: video.description,
        creatorComments: [] as string[],
        about: false,
      }));
      if (entry.channel.description.trim()) {
        posts.push({ id: "", title: "", description: entry.channel.description, creatorComments: [], about: true });
      }
      const placeTexts = posts.map((post) => ({
        title: post.title,
        description: post.description,
        about: post.about,
      }));
      if (entry.channel.keywords.length > 0) {
        placeTexts.push({ title: "", description: entry.channel.keywords.join(" "), about: true });
      }
      const listedUploads = uploadIds.has(entry.channel.id) || !entry.channel.uploadsPlaylistId;
      const expectedUploads = uploadIds.get(entry.channel.id) ?? [];
      const textsReady = listedUploads && (expectedUploads.length === 0 || videos.length > 0 || !quotaStopped);
      const hasCommentTarget = posts.some((post) => post.id);
      let commentsFinished = textsReady && !hasCommentTarget;
      if (textsReady && hasCommentTarget && !quotaStopped && commentCalls < COMMENT_CALL_BUDGET) {
        commentsFinished = true;
        let fetched = 0;
        for (const post of posts) {
          await stop();
          if (!post.id || fetched >= CREATOR_COMMENT_VIDEOS) break;
          if (commentCalls >= COMMENT_CALL_BUDGET) {
            commentsFinished = false;
            break;
          }
          try {
            post.creatorComments = await searchClient.listCommentTexts(post.id);
            commentCalls += 1;
            fetched += 1;
          } catch (error) {
            if (error instanceof JobCancelled) throw error;
            if (error instanceof ReadBudgetExhausted) readBudgetSpent = true;
            if (error instanceof YouTubeApiError && error.code === "QUOTA") quotaStopped = true;
            commentsFinished = false;
            break;
          }
        }
      }
      const read = textsReady ? channelLanguageRead(posts) : { language: null, conclusive: false };
      const places = textsReady ? readContentCountries(placeTexts) : { countries: [], conclusive: false };
      entry.contentCountries = contentCountryList(places.countries) ?? (places.conclusive ? "" : null);
      entry.textsReady = textsReady;
      // A short sample that names no language is read again later. A finished read is kept.
      entry.languageSettled = textsReady && commentsFinished && read.conclusive;
      const spoken = read.language;
      entry.channel.defaultLanguage = spoken;
      if (!textsReady) continue;
      entry.languageOk = !isSpecificLanguageChoice(languages) || storedLanguageCovers(spoken, languages);
    }
  };
  /* The band keeps three times what one run needs to show, but only the first
     slice used to be read: every rejection during the read — inactive, other
     language, other country — shrank the result for good while the surplus sat
     unread, so a run could stop at 8 of 20 with forty in-band channels it never
     looked at. The surplus is read now, and only once the target was missed. */
  const attempted: PoolEntry[] = [];
  const surplus = ordered.slice(pool);
  let wave: PoolEntry[] = firstWave;
  for (;;) {
    if (wave.length === 0) break;
    attempted.push(...wave);
    await readEntries(wave);
    if (countMatches(attempted) >= target) break;
    if (quotaStopped || readOver()) break;
    wave = surplus.splice(0, pool);
  }
  /* Why a kept channel did not survive the read. Counted, because a silent
     `false` here is what made an empty match unreadable. */
  const missed = { inactive: 0, language: 0, country: 0 };
  const matching: PoolEntry[] = [];
  for (const entry of attempted) {
    const verdict = survivesRead(entry);
    if (verdict === "inactive") missed.inactive += 1;
    else if (verdict === "language") missed.language += 1;
    else if (verdict === "country") missed.country += 1;
    note(entry.channel.id, entry.channel.title, verdict === "matched" ? "in_band" : verdict);
    if (verdict === "matched") matching.push(entry);
  }
  const matched = new Set(matching);
  return {
    channels: matching.slice(0, target),
    unread: attempted.filter((entry) => !entry.textsReady),
    dropped: attempted.filter((entry) => entry.textsReady && entry.languageSettled && !matched.has(entry)),
    /* In-band channels this run never read: the target was reached, or the clock
       ran out first. They are stored unread so the next search does not pay for
       the same discovery again. */
    surplus,
    inspected,
    quotaStopped,
    /** Channels the subscriber band let through, before the per-channel reads. */
    kept: kept.size,
    /** How many of them were actually read, and whether the read ran out of time. */
    read: uploadIds.size,
    readBudgetSpent,
    /** Why a read channel was rejected, one reason per channel. */
    missed,
    /** Why a search hit never reached `kept`. Zero everywhere means nothing was read. */
    filtered,
    /** One reason per inspected channel, for the job's record details. */
    evidence,
  };
}

/** The step the advertiser is shown. Kept off the ICP text sent to the model. */
async function markSearchPhase(
  brandId: string,
  processingJobId: string,
  phase: "catalog" | "writing" | "youtube",
) {
  const current = await prisma.brandIcp.findFirst({
    where: { id: brandId, processingJobId },
    select: { snapshot: true },
  });
  if (!current) return;
  const base =
    current.snapshot && typeof current.snapshot === "object" && !Array.isArray(current.snapshot)
      ? { ...(current.snapshot as Record<string, unknown>) }
      : {};
  await prisma.brandIcp.updateMany({
    where: { id: brandId, processingJobId },
    data: { snapshot: { ...base, searchPhase: phase } as Prisma.InputJsonValue },
  });
}

async function loadChannels(ids: string[], client: CatalogClient) {
  if (ids.length === 0) return [];
  const channels = [];
  for (let index = 0; index < ids.length; index += 50) {
    channels.push(...(await client.listChannels(ids.slice(index, index + 50))));
  }
  return channels;
}
