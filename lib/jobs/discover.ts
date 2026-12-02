import { prisma } from "@/lib/db";
import { writeChannelDomain } from "@/lib/icp/channel-domain";
import { writeChannelIcp } from "@/lib/icp/channel-icp";
import { discardCreatorIfUnreachable } from "@/lib/creators/contact";
import { logger } from "@/lib/logger";
import { fetchPublicPage, fetchPublicText } from "@/lib/email/crawl";
import { EmailDiscoveryService, type EmailCandidate } from "@/lib/email/discovery";
import { hunterProviderFromEnv } from "@/lib/email/providers";
import { saveDiscoveredChannel } from "@/lib/creators/store";
import { isCancelled, markRunning, recordJobError, refreshJobCounts, updateProgress } from "@/lib/jobs/progress";
import { MAX_CREATOR_SUBSCRIBERS } from "@/lib/constants";
import { qualifiesForStorage } from "@/lib/youtube/qualify";
import { YouTubeApiError, createYouTubeClient, matchesSearchCountry, matchesSubscriberRange, type CatalogClient } from "@/lib/youtube/client";
import { readCatalogSource } from "@/lib/youtube/catalog-source";
import { createInvidiousClient, invidiousInstance } from "@/lib/youtube/invidious";
import type { SocialProfiles } from "@/lib/youtube/contacts";
import { discoverYouTubeChannels, topicTier, type DiscoveredChannel, type DiscoveryProgress } from "@/lib/youtube/discovery";
import { reuseLimit } from "@/lib/youtube/terms";
import { youtubeQuotaDayStart } from "@/lib/youtube/quota-day";
import { fillMissingMatchCriteria, type StoredMatchCriteria } from "@/lib/jobs/import-criteria";
import {
  FILL_REQUEST_GAP_MS,
  FILL_SEARCH_CALL_GAP_MS,
  SEARCH_CALL_GAP_MS,
  SEARCH_REQUEST_GAP_MS,
  fillRunBudget,
  fillWindowStart,
  isFillPayload,
  paceYouTubeFetch,
} from "@/lib/jobs/fill-pool";

async function recordQuota(searchJobId: string, units: number, operation: string, success: boolean, message?: string) {
  await prisma.apiUsage.create({
    data: { provider: "youtube", operation, units, success, message: message?.slice(0, 300) },
  });
  await prisma.searchJob.update({ where: { id: searchJobId }, data: { quotaUsed: { increment: units } } });
}

function service() {
  const hunter = hunterProviderFromEnv({
    provider: process.env.CONTACT_PROVIDER,
    apiKey: process.env.CONTACT_SEARCH_API_KEY,
  });
  return new EmailDiscoveryService({
    maxPages: Number(process.env.MAX_PAGES_PER_DOMAIN || 10),
    fetchPage: fetchPublicPage,
    fetchText: fetchPublicText,
    licensedLookup: hunter.configured ? (domain) => hunter.findByDomain(domain) : undefined,
  });
}

export async function runDiscoverCreators(jobId: string) {
  const job = await prisma.processingJob.findUnique({ where: { id: jobId }, include: { searchJob: true } });
  if (!job?.searchJob) throw new Error("Search job is missing");
  const search = job.searchJob;
  if (!(await markRunning(jobId))) return;
  await prisma.searchJob.update({
    where: { id: search.id },
    data: { status: "RUNNING", startedAt: search.startedAt ?? new Date() },
  });

  const payload = (job.payload ?? {}) as { channels?: DiscoveredChannel[] };
  let channels = payload.channels ?? [];
  let duplicates = 0;
  let noEmail = 0;
  let catalogClient: CatalogClient | null = null;

  async function catalog(): Promise<CatalogClient> {
    if (catalogClient) return catalogClient;
    if ((await readCatalogSource()) === "invidious") {
      const origin = invidiousInstance(process.env.INVIDIOUS_INSTANCE);
      if (origin) {
        catalogClient = createInvidiousClient(origin, fetch);
        return catalogClient;
      }
    }
    const daily = Number(process.env.YOUTUBE_DAILY_QUOTA || 10000);
    const used = await prisma.apiUsage.aggregate({
      _sum: { units: true },
      where: { provider: "youtube", createdAt: { gte: youtubeQuotaDayStart() } },
    });
    let consumed = used._sum.units ?? 0;
    catalogClient = createYouTubeClient(
      fetch,
      async (units, operation, success, message) => {
        consumed += units;
        await recordQuota(search.id, units, operation, success, message);
      },
      (units) => {
        if (consumed + units > daily) {
          throw new YouTubeApiError("The daily YouTube quota budget would be exceeded by the next request.", "QUOTA");
        }
      },
    );
    return catalogClient;
  }

  async function publish(progress: DiscoveryProgress) {
    const percent = Math.min(95, Math.round((progress.found / Math.max(1, search.maxResults)) * 100));
    await prisma.processingJob.update({
      where: { id: jobId },
      data: {
        progress: percent,
        processedRecords: progress.found,
        totalRecords: search.maxResults,
        payload: { ...(payload as object), phase: progress.phase, scanned: progress.scanned, found: progress.found },
      },
    });
    await prisma.searchJob.update({
      where: { id: search.id },
      data: { progress: percent, processedRecords: progress.found },
    });
  }

  async function persistChannel(channel: DiscoveredChannel) {
    const key = channel.id;
    const existingItem = await prisma.jobItem.findUnique({ where: { jobId_externalKey: { jobId, externalKey: key } } });
    if (existingItem?.status === "COMPLETED") return;
    const item = existingItem
      ? await prisma.jobItem.update({ where: { id: existingItem.id }, data: { status: "RUNNING", attempts: { increment: 1 } } })
      : await prisma.jobItem.create({ data: { jobId, externalKey: key, status: "RUNNING", attempts: 1 } });
    try {
      const saved = await saveDiscoveredChannel(channel, { source: "YOUTUBE_SEARCH" });
      if (!saved.creator.channelIcp) {
        try {
          const profile = await writeChannelIcp(channel);
          const domain = await writeChannelDomain({
            id: channel.id,
            title: channel.title,
            description: channel.description,
            keywords: channel.keywords,
            channelIcp: profile,
          });
          await prisma.creator.update({
            where: { id: saved.creator.id },
            data: {
              channelIcp: profile,
              ...(domain ? { channelDomain: domain } : {}),
            },
          });
        } catch (error) {
          logger.error("channel icp failed", {
            creatorId: saved.creator.id,
            message: error instanceof Error ? error.message : "unknown",
          });
        }
      }
      if (saved.duplicate) duplicates += 1;
      let foundEmails = channel.descriptionEmails.length;
      const onTopic = topicTier({
        title: channel.title,
        handle: channel.customUrl,
        description: channel.description,
        keywords: search.keywords,
      }) === "strong";
      const missingSocial = !saved.creator.instagramUrl || !saved.creator.twitterUrl || !saved.creator.tiktokUrl;
      if (onTopic && channel.officialWebsiteUrl && (channel.descriptionEmails.length === 0 || missingSocial)) {
        const outcome = await service().discover({
          description: channel.description,
          channelUrl: saved.creator.channelUrl,
          existingWebsite: saved.creator.officialWebsiteUrl,
        });
        foundEmails = await applyEmailOutcome(saved.creator.id, outcome.website, outcome.emails, outcome.socials);
      }
      if (await discardCreatorIfUnreachable(saved.creator.id)) {
        noEmail += 1;
        await prisma.jobItem.update({
          where: { id: item.id },
          data: {
            status: "COMPLETED",
            creatorId: null,
            result: {
              dropped: "no-usable-contact-or-channel-icp",
              reason: "Dropped after save — no usable email, social profile, or channel ICP left.",
            },
          },
        });
        return;
      }
      try {
        await fillMissingMatchCriteria(
          await catalog(),
          saved.creator.id,
          channel.id,
          matchCriteriaOf(saved.creator),
        );
      } catch (error) {
        // Stated country / language can wait for matching; the channel itself is already saved.
        logger.warn("discover match criteria skipped", {
          creatorId: saved.creator.id,
          message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
        });
      }
      await prisma.jobItem.update({
        where: { id: item.id },
        data: {
          status: "COMPLETED",
          creatorId: saved.creator.id,
          result: {
            duplicate: saved.duplicate,
            emails: foundEmails,
            reason: saved.duplicate
              ? "Channel was already in the catalog — existing record was kept."
              : foundEmails > 0
                ? `Saved with ${foundEmails} public email${foundEmails === 1 ? "" : "s"}.`
                : "Saved without a public email yet.",
          },
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to save channel";
      await prisma.jobItem.update({ where: { id: item.id }, data: { status: "FAILED", lastError: message.slice(0, 500) } });
      await recordJobError(jobId, message, key, true);
    }
  }

  let reusedCount = 0;
  try {
    if (channels.length === 0) {
      const fill = isFillPayload(payload);
      // Manual Discover wants new channels only. The nightly fill may still reuse
      // on-topic stock for half the lot, then search for the rest.
      const reusedIds = fill ? await attachReusableCreators(jobId, search) : [];
      reusedCount = reusedIds.length;
      const knownIds = await knownYoutubeChannelIds();
      const excludeChannelIds = [...new Set([...knownIds, ...reusedIds])];
      const remaining = Math.max(0, search.maxResults - reusedCount);
      if (reusedCount > 0) await publish({ phase: "saving", scanned: reusedCount, found: reusedCount });
      if (remaining > 0) {
        const daily = Number(process.env.YOUTUBE_DAILY_QUOTA || 10000);
        const since = youtubeQuotaDayStart();
        const used = await prisma.apiUsage.aggregate({
          _sum: { units: true },
          where: { provider: "youtube", createdAt: { gte: since } },
        });
        let consumed = used._sum.units ?? 0;
        const tonight = fill
          ? await prisma.searchJob.aggregate({
              _sum: { quotaUsed: true },
              where: {
                createdAt: { gte: fillWindowStart() },
                processingJob: { is: { payload: { path: ["fill"], equals: true } } },
              },
            })
          : null;
        const runBudget = fill ? fillRunBudget(tonight?._sum.quotaUsed ?? 0, daily - consumed) : daily - consumed;
        const ceiling = consumed + runBudget;
        const invidious = (await readCatalogSource()) === "invidious" ? invidiousInstance(process.env.INVIDIOUS_INSTANCE) : null;
        if (invidious || runBudget > 0) {
          const paced = fill
            ? paceYouTubeFetch(fetch, FILL_REQUEST_GAP_MS, FILL_SEARCH_CALL_GAP_MS)
            : paceYouTubeFetch(fetch, SEARCH_REQUEST_GAP_MS, SEARCH_CALL_GAP_MS);
          const client = invidious
            ? createInvidiousClient(invidious, paced)
            : createYouTubeClient(
            paced,
            (units, operation, success, message) => {
              consumed += units;
              return recordQuota(search.id, units, operation, success, message);
            },
            (units) => {
              const limit = fill ? ceiling : daily;
              if (consumed + units > limit) {
                throw new YouTubeApiError(
                  fill && ceiling < daily
                    ? "The nightly creator pool stopped at its unit cap."
                    : "The daily YouTube quota budget would be exceeded by the next request.",
                  "QUOTA",
                );
              }
            },
          );
          catalogClient = client;
          const discovered = await discoverYouTubeChannels(
            client,
            {
              keywords: search.keywords,
              countries: search.countries,
              language: search.language,
              minSubscribers: search.minSubscribers,
              maxSubscribers: Math.min(search.maxSubscribers ?? MAX_CREATOR_SUBSCRIBERS, MAX_CREATOR_SUBSCRIBERS),
              maxResults: remaining,
              recencyDays: search.recencyDays,
              excludeChannelIds,
            },
            () => isCancelled(jobId),
            {
              onProgress: (progress) => publish({ ...progress, found: progress.found + reusedCount }),
              onChannel: async (channel) => {
                channels.push(channel);
                await persistChannel(channel);
              },
            },
          );
          channels = discovered.channels;
          duplicates += discovered.duplicates;
          await prisma.processingJob.update({
            where: { id: jobId },
            data: { payload: { ...(payload as object), channels, phase: "saving" }, duplicatesPrevented: duplicates, totalRecords: channels.length + reusedCount },
          });
        }
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "YouTube discovery failed";
    const partial = channels.length > 0 || reusedCount > 0
      || (error instanceof YouTubeApiError && (error.code === "QUOTA" || error.code === "RETRYABLE"));
    await recordJobError(jobId, message, undefined, false);
    await prisma.searchJob.update({
      where: { id: search.id },
      data: { status: partial ? "PARTIALLY_COMPLETED" : "FAILED", errorSummary: message, completedAt: new Date() },
    });
    await refreshJobCounts(jobId, { duplicates, errorSummary: message });
    return;
  }

  if (await isCancelled(jobId)) {
    await prisma.searchJob.update({ where: { id: search.id }, data: { status: "CANCELLED", completedAt: new Date() } });
    await refreshJobCounts(jobId, { duplicates });
    return;
  }

  let index = 0;
  for (const channel of channels) {
    if (await isCancelled(jobId)) break;
    const existingItem = await prisma.jobItem.findUnique({ where: { jobId_externalKey: { jobId, externalKey: channel.id } } });
    if (existingItem?.status === "COMPLETED") {
      index += 1;
      continue;
    }
    await persistChannel(channel);
    index += 1;
    await updateProgress(jobId, index, channels.length);
  }

  const status = await refreshJobCounts(jobId, { noEmail, duplicates });
  const counts = await prisma.processingJob.findUnique({ where: { id: jobId }, select: { successCount: true } });
  await prisma.searchJob.update({
    where: { id: search.id },
    data: {
      status: status ?? "COMPLETED",
      progress: 100,
      totalRecords: channels.length + reusedCount,
      processedRecords: index,
      successCount: counts?.successCount ?? 0,
      noEmailCount: noEmail,
      duplicatesPrevented: duplicates,
      completedAt: new Date(),
    },
  });
}

export async function applyEmailOutcome(
  creatorId: string,
  website: { officialWebsiteUrl: string | null; websiteStatus: "FOUND" | "UNAVAILABLE"; websiteEvidence: string },
  emails: EmailCandidate[],
  socials?: SocialProfiles,
) {
  let created = 0;
  await prisma.$transaction(async (tx) => {
    const current = await tx.creator.findUnique({ where: { id: creatorId }, include: { emails: { select: { id: true } } } });
    const keepWebsite = !website.officialWebsiteUrl && current?.officialWebsiteUrl;
    const hasStoredEmail = (current?.emails.length ?? 0) > 0;
    await tx.creator.update({
      where: { id: creatorId },
      data: {
        officialWebsiteUrl: website.officialWebsiteUrl ?? current?.officialWebsiteUrl ?? null,
        websiteStatus: website.officialWebsiteUrl ? "FOUND" : keepWebsite ? current.websiteStatus : "UNAVAILABLE",
        websiteEvidence: website.officialWebsiteUrl || !keepWebsite ? website.websiteEvidence : current?.websiteEvidence,
        ...(socials?.instagram && !current?.instagramUrl ? { instagramUrl: socials.instagram } : {}),
        ...(socials?.twitter && !current?.twitterUrl ? { twitterUrl: socials.twitter } : {}),
        ...(socials?.tiktok && !current?.tiktokUrl ? { tiktokUrl: socials.tiktok } : {}),
        emailSearchStatus: emails.length > 0
          ? (emails.some((email) => email.verificationStatus === "NEEDS_REVIEW") ? "NEEDS_REVIEW" : "FOUND")
          : hasStoredEmail
            ? current?.emailSearchStatus === "NOT_SEARCHED" ? "FOUND" : current?.emailSearchStatus
            : "NOT_FOUND",
      },
    });
    for (const candidate of emails) {
      const existing = await tx.emailContact.findUnique({
        where: { creatorId_normalizedEmail: { creatorId, normalizedEmail: candidate.normalizedEmail } },
      });
      if (existing) {
        await tx.dedupEvent.create({
          data: { kind: "email", key: `${creatorId}:${candidate.normalizedEmail}`, source: candidate.sourceType },
        });
        continue;
      }
      await tx.emailContact.create({
        data: {
          creatorId,
          emailAddress: candidate.emailAddress,
          normalizedEmail: candidate.normalizedEmail,
          sourceUrl: candidate.sourceUrl,
          sourceType: candidate.sourceType,
          extractionMethod: candidate.extractionMethod,
          confidenceStatus: candidate.confidenceStatus,
          verificationStatus: candidate.verificationStatus,
          isOnOfficialDomain: candidate.isOnOfficialDomain,
          isGenericInbox: candidate.isGenericInbox,
          pageTitle: candidate.pageTitle,
          provenanceNote: sourceNote(candidate.sourceType),
        },
      });
      created += 1;
    }
  });
  return created;
}

function matchCriteriaOf(creator: {
  languageCheckedAt: Date | null;
  languageReadVersion: number;
  contentCountries: string | null;
  averageViews: number | null;
  lastActiveAt: Date | null;
  recentPublicVideos: unknown;
  publishesLongForm: boolean | null;
  publishesShorts: boolean | null;
}): StoredMatchCriteria {
  return {
    languageCheckedAt: creator.languageCheckedAt,
    languageReadVersion: creator.languageReadVersion,
    contentCountries: creator.contentCountries,
    averageViews: creator.averageViews,
    lastActiveAt: creator.lastActiveAt,
    recentPublicVideos: creator.recentPublicVideos,
    publishesLongForm: creator.publishesLongForm,
    publishesShorts: creator.publishesShorts,
  };
}

async function knownYoutubeChannelIds() {
  const rows = await prisma.creator.findMany({ select: { youtubeChannelId: true } });
  return rows.map((row) => row.youtubeChannelId);
}

async function attachReusableCreators(
  jobId: string,
  search: {
    keywords: string[];
    countries: string[];
    minSubscribers: number | null;
    maxSubscribers: number | null;
    maxResults: number;
  },
) {
  const rows = await prisma.creator.findMany({
    where: { hidden: false, emails: { some: {} } },
    orderBy: [{ relevanceScore: "desc" }, { discoveredAt: "desc" }],
    take: 300,
    select: {
      id: true,
      youtubeChannelId: true,
      channelName: true,
      channelHandle: true,
      description: true,
      country: true,
      discoveryRegion: true,
      contentCountries: true,
      subscriberCount: true,
      subscriberVisibility: true,
      lastActiveAt: true,
      averageViews: true,
    },
  });
  const limit = reuseLimit(search.maxResults);
  const chosen = [];
  for (const creator of rows) {
    if (chosen.length >= limit) break;
    const tier = topicTier({
      title: creator.channelName,
      handle: creator.channelHandle,
      description: creator.description,
      keywords: search.keywords,
    });
    if (tier !== "strong") continue;
    if (!matchesSearchCountry(creator, search.countries)) continue;
    if (!matchesSubscriberRange(creator.subscriberVisibility, creator.subscriberCount, search.minSubscribers, Math.min(search.maxSubscribers ?? MAX_CREATOR_SUBSCRIBERS, MAX_CREATOR_SUBSCRIBERS))) continue;
    if (!qualifiesForStorage({
      lastActiveAt: creator.lastActiveAt,
      subscriberCount: creator.subscriberCount,
      subscriberVisibility: creator.subscriberVisibility,
      averageViews: creator.averageViews,
    })) continue;
    chosen.push(creator);
  }
  for (const creator of chosen) {
    const existing = await prisma.jobItem.findUnique({
      where: { jobId_externalKey: { jobId, externalKey: creator.youtubeChannelId } },
    });
    if (existing?.status === "COMPLETED") continue;
    if (existing) {
      await prisma.jobItem.update({
        where: { id: existing.id },
        data: {
          status: "COMPLETED",
          creatorId: creator.id,
          result: { reused: true, reason: "Reused an on-topic creator already in the catalog." },
        },
      });
    } else {
      await prisma.jobItem.create({
        data: {
          jobId,
          externalKey: creator.youtubeChannelId,
          status: "COMPLETED",
          creatorId: creator.id,
          attempts: 0,
          result: { reused: true, reason: "Reused an on-topic creator already in the catalog." },
        },
      });
    }
  }
  return chosen.map((creator) => creator.youtubeChannelId);
}

function sourceNote(sourceType: string) {
  if (sourceType === "CHANNEL_DESCRIPTION") {
    return "Published in the channel description returned as public metadata. This is not YouTube's private contact-email field.";
  }
  if (sourceType === "LICENSED_PROVIDER") return "Returned by the configured licensed contact provider. Not marked verified.";
  if (sourceType === "MAILTO") return "Extracted from a public mailto link.";
  return "Extracted from a public page on a website or link hub published by the creator.";
}

export async function runEmailDiscovery(jobId: string) {
  const job = await prisma.processingJob.findUnique({ where: { id: jobId } });
  if (!job) return;
  if (!(await markRunning(jobId))) return;
  const creatorIds = Array.isArray((job.payload as { creatorIds?: string[] }).creatorIds)
    ? (job.payload as { creatorIds: string[] }).creatorIds
    : [];
  await prisma.processingJob.update({ where: { id: jobId }, data: { totalRecords: creatorIds.length } });
  const discovery = service();
  let index = 0;
  let noEmail = 0;
  let duplicates = 0;
  for (const creatorId of creatorIds) {
    if (await isCancelled(jobId)) break;
    const existing = await prisma.jobItem.findUnique({
      where: { jobId_externalKey: { jobId, externalKey: creatorId } },
    });
    if (existing?.status === "COMPLETED") {
      index += 1;
      continue;
    }
    const item = existing
      ? await prisma.jobItem.update({ where: { id: existing.id }, data: { status: "RUNNING", attempts: { increment: 1 } } })
      : await prisma.jobItem.create({ data: { jobId, externalKey: creatorId, creatorId, status: "RUNNING", attempts: 1 } });
    try {
      const creator = await prisma.creator.findUnique({ where: { id: creatorId } });
      if (!creator || creator.hidden) throw new Error("Creator not found");
      const outcome = await discovery.discover({
        description: creator.description,
        channelUrl: creator.channelUrl,
        existingWebsite: creator.officialWebsiteUrl,
      });
      const created = await applyEmailOutcome(creator.id, outcome.website, outcome.emails, outcome.socials);
      if (outcome.emails.length === 0) noEmail += 1;
      duplicates += Math.max(0, outcome.emails.length - created);
      const notes = outcome.notes.slice(0, 8);
      const emailCount = outcome.emails.length;
      await prisma.jobItem.update({
        where: { id: item.id },
        data: {
          status: "COMPLETED",
          result: {
            emails: emailCount,
            notes,
            reason:
              emailCount > 0
                ? `Found ${emailCount} public email${emailCount === 1 ? "" : "s"}.${notes[0] ? ` ${notes[0]}` : ""}`
                : `No public email found on the channel description or linked sites.${notes[0] ? ` ${notes[0]}` : ""}`,
          },
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Email discovery failed";
      await prisma.jobItem.update({ where: { id: item.id }, data: { status: "FAILED", lastError: message.slice(0, 500) } });
      await recordJobError(jobId, message, creatorId, true);
    }
    index += 1;
    await updateProgress(jobId, index, creatorIds.length);
  }
  await refreshJobCounts(jobId, { noEmail, duplicates });
}
