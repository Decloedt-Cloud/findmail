import { readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DuplicateStrategy } from "@prisma/client";
import { discardCreatorIfUnreachable, creatorHasUsableEmail } from "@/lib/creators/contact";
import { contactDiscoveryService } from "@/lib/creators/contact-probe";
import { provenanceNote } from "@/lib/creators/email";
import { mapImportRows, parseCsv, toCsv, type CsvField, type ImportRow } from "@/lib/csv";
import { prisma, isUniqueViolation } from "@/lib/db";
import { assessEmail } from "@/lib/email/normalize";
import { writeChannelDomain } from "@/lib/icp/channel-domain";
import { writeChannelIcp } from "@/lib/icp/channel-icp";
import { resolveStagedImport } from "@/lib/imports/staged";
import { applyEmailOutcome } from "@/lib/jobs/discover";
import { fillMissingMatchCriteria, type StoredMatchCriteria } from "@/lib/jobs/import-criteria";
import { isCancelled, markRunning, recordJobError, refreshJobCounts, updateProgress } from "@/lib/jobs/progress";
import { logger } from "@/lib/logger";
import { ensureDataDirs, insideDir, paths } from "@/lib/paths";
import { assertPublicHttpUrl } from "@/lib/ssrf";
import { YouTubeApiError, createYouTubeClient, parseYouTubeReference, type CatalogClient } from "@/lib/youtube/client";
import { readCatalogSource } from "@/lib/youtube/catalog-source";
import { createInvidiousClient, invidiousInstance } from "@/lib/youtube/invidious";
import { youtubeQuotaDayStart } from "@/lib/youtube/quota-day";

type StoredRow = { input?: ImportRow };

export async function runImport(jobId: string) {
  const job = await prisma.processingJob.findUnique({ where: { id: jobId }, include: { importBatch: true } });
  if (!job?.importBatch) throw new Error("Import batch is missing");
  if (!(await markRunning(jobId))) return;
  const batch = job.importBatch;
  await prisma.importBatch.update({ where: { id: batch.id }, data: { status: "RUNNING" } });

  const pending = await prisma.jobItem.count({ where: { jobId } });
  if (pending === 0) {
    const text = await readFile(batch.storedFilePath, "utf8");
    const { rows, errors } = prepareRows(text, batch.columnMapping as Record<string, string>);
    await prisma.processingJob.update({ where: { id: jobId }, data: { totalRecords: rows.length + errors.length } });
    await prisma.importBatch.update({ where: { id: batch.id }, data: { totalRows: rows.length + errors.length } });
    if (errors.length > 0) {
      await prisma.jobItem.createMany({
        data: errors.map((error) => ({
          jobId,
          externalKey: `row:${error.rowNumber}`,
          status: "FAILED" as const,
          lastError: error.message,
          attempts: 1,
        })),
      });
      for (const error of errors) await recordJobError(jobId, error.message, `row:${error.rowNumber}`, false);
    }
    await prisma.jobItem.createMany({
      data: rows.map((row) => ({
        jobId,
        externalKey: `row:${row.rowNumber}`,
        status: "QUEUED" as const,
        result: { input: row },
      })),
    });
  }

  const items = await prisma.jobItem.findMany({ where: { jobId, status: { in: ["QUEUED", "RUNNING"] } }, orderBy: { externalKey: "asc" } });
  const total = await prisma.jobItem.count({ where: { jobId } });
  let index = total - items.length;
  /**
   * Seeded from the rows already settled, so a resumed run keeps the counters it
   * had instead of starting again from zero.
   */
  const prior = await prisma.jobItem.groupBy({ by: ["status"], where: { jobId }, _count: { _all: true } });
  const priorCount = (status: string) => prior.find((row) => row.status === status)?._count._all ?? 0;
  let imported = priorCount("COMPLETED");
  let failedCount = priorCount("FAILED");
  let duplicates = job.duplicatesPrevented;
  let noEmail = job.noEmailCount;
  for (const item of items) {
    if (await isCancelled(jobId)) break;
    const row = (item.result as StoredRow | null)?.input;
    if (!row) continue;
    await prisma.jobItem.update({ where: { id: item.id }, data: { status: "RUNNING", attempts: { increment: 1 } } });
    try {
      const saved = await importRow(row, batch.duplicateStrategy);
      if (saved.duplicate) duplicates += 1;
      if (!saved.hasEmail) noEmail += 1;
      imported += 1;
      await prisma.jobItem.update({
        where: { id: item.id },
        data: {
          status: "COMPLETED",
          creatorId: saved.creatorId,
          result: {
            input: row,
            duplicate: saved.duplicate,
            reason: saved.duplicate
              ? "Channel was already in the catalog — treated as a duplicate."
              : "Channel imported from the CSV.",
          },
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Import row failed";
      const retryable = error instanceof YouTubeApiError && error.code === "RETRYABLE";
      failedCount += 1;
      await prisma.jobItem.update({ where: { id: item.id }, data: { status: "FAILED", lastError: message.slice(0, 500), result: { input: row } } });
      await recordJobError(jobId, message, item.externalKey, retryable);
      if (error instanceof YouTubeApiError && error.code === "QUOTA") {
        await refreshJobCounts(jobId, { duplicates, noEmail, errorSummary: message });
        await prisma.importBatch.update({ where: { id: batch.id }, data: { status: "PARTIALLY_COMPLETED", duplicateCount: duplicates, completedAt: new Date() } });
        await cleanupImportCsv(job.payload, batch.storedFilePath);
        return;
      }
    }
    index += 1;
    /* Counters travel with the progress write: one statement per row, and the job
       page stops showing four zeros while the records list is already moving. */
    await updateProgress(jobId, index, total, { imported, failed: failedCount, duplicates, noEmail });
  }

  await ensureDataDirs();
  const failed = await prisma.jobItem.findMany({ where: { jobId, status: "FAILED" }, orderBy: { externalKey: "asc" } });
  let errorReportPath: string | null = null;
  if (failed.length > 0) {
    errorReportPath = path.join(paths.imports, `${batch.id}-errors.csv`);
    await writeFile(errorReportPath, toCsv(["record", "message"], failed.map((item) => [item.externalKey, item.lastError ?? ""])), "utf8");
  }
  const status = await refreshJobCounts(jobId, { duplicates, noEmail });
  const success = await prisma.jobItem.count({ where: { jobId, status: "COMPLETED" } });
  await prisma.importBatch.update({
    where: { id: batch.id },
    data: {
      status: status ?? "COMPLETED",
      processedRows: index,
      successCount: success,
      errorCount: failed.length,
      duplicateCount: duplicates,
      errorReportPath,
      completedAt: new Date(),
    },
  });
  await cleanupImportCsv(job.payload, batch.storedFilePath);
}

/** Drop the working upload and the staged source CSV once the import has finished. */
async function cleanupImportCsv(payload: unknown, storedFilePath: string) {
  const token =
    payload && typeof payload === "object" && typeof (payload as { token?: unknown }).token === "string"
      ? (payload as { token: string }).token
      : null;

  let stagedName: string | null = null;
  if (token) {
    const metaPath = path.join(paths.uploads, `${token}.json`);
    const csvPath = path.join(paths.uploads, `${token}.csv`);
    if (insideDir(paths.uploads, metaPath)) {
      try {
        const meta = JSON.parse(await readFile(metaPath, "utf8")) as { stagedSource?: unknown };
        if (typeof meta.stagedSource === "string") stagedName = meta.stagedSource;
      } catch {
        // meta already gone
      }
      await unlink(metaPath).catch(() => undefined);
    }
    if (insideDir(paths.uploads, csvPath)) {
      await unlink(csvPath).catch(() => undefined);
    }
  }

  if (storedFilePath && insideDir(paths.uploads, storedFilePath)) {
    await unlink(storedFilePath).catch(() => undefined);
  }

  if (stagedName) {
    const stagedPath = resolveStagedImport(stagedName);
    if (stagedPath) await unlink(stagedPath).catch(() => undefined);
  }
}

function prepareRows(text: string, mapping: Record<string, string>) {
  const table = parseCsv(text);
  const numericMapping: Record<number, CsvField> = {};
  for (const [key, value] of Object.entries(mapping)) numericMapping[Number(key)] = value as CsvField;
  const mapped = mapImportRows(table, numericMapping);
  const rows: ImportRow[] = [];
  const errors = [...mapped.errors];
  for (const row of mapped.rows) {
    const issue = validateRow(row);
    if (issue) errors.push({ rowNumber: row.rowNumber, message: issue });
    else rows.push(row);
  }
  return { rows, errors };
}

function validateRow(row: ImportRow) {
  if (!row.channelId && !row.channelUrl && !row.videoUrl) return "A channel id, channel URL, or video URL is required";
  if (row.country && !/^[A-Z]{2}$/.test(row.country)) return "Country must be a 2-letter code";
  if (row.websiteUrl) {
    try {
      assertPublicHttpUrl(row.websiteUrl);
    } catch (error) {
      return error instanceof Error ? error.message : "Website URL is not allowed";
    }
  }
  if (row.email) {
    const assessment = assessEmail(row.email);
    if (!assessment.validSyntax || assessment.placeholder) return assessment.reason ?? "Invalid email";
  }
  return null;
}

async function channelIcpFor(source: {
  id: string;
  title: string;
  description: string;
  keywords: string[];
  country: string | null;
}) {
  try {
    return await writeChannelIcp(source);
  } catch (error) {
    // An ICP failure must not block the channel itself from being imported.
    logger.error("csv import channel icp failed", {
      channelId: source.id,
      message: error instanceof Error ? error.message : "unknown",
    });
    return null;
  }
}

async function channelDomainFor(
  source: {
    id: string;
    title: string;
    description: string;
    keywords: string[];
  },
  icp: Awaited<ReturnType<typeof writeChannelIcp>>,
) {
  try {
    return await writeChannelDomain({ ...source, channelIcp: icp });
  } catch (error) {
    logger.warn("csv import channel domain skipped", {
      channelId: source.id,
      message: error instanceof Error ? error.message : "unknown",
    });
    return null;
  }
}

/** A social column, kept only when it is a public http(s) address — never a trap. */
function socialUrl(value: string | null | undefined): string | null {
  const raw = value?.trim();
  if (!raw) return null;
  try {
    return assertPublicHttpUrl(raw).toString();
  } catch {
    return null;
  }
}

export async function importRow(row: ImportRow, strategy: DuplicateStrategy) {
  let channelId = row.channelId;
  let resolvedName = row.channelName;
  let description: string | null = null;
  let thumbnailUrl: string | null = null;
  let handle: string | null = null;
  let keywords: string[] = [];
  /** About-panel / Data API country when the CSV left the column empty. */
  let resolvedCountry: string | null = row.country;
  let detailsLoaded = false;
  let client: CatalogClient | null = null;
  const youtube = async () => {
    if (client) return client;
    if ((await readCatalogSource()) === "invidious") {
      const origin = invidiousInstance(process.env.INVIDIOUS_INSTANCE);
      if (origin) {
        client = createInvidiousClient(origin, fetch);
        return client;
      }
    }
    const daily = Number(process.env.YOUTUBE_DAILY_QUOTA || 10000);
    const used = await prisma.apiUsage.aggregate({
      _sum: { units: true },
      where: { provider: "youtube", createdAt: { gte: youtubeQuotaDayStart() } },
    });
    let consumed = used._sum.units ?? 0;
    client = createYouTubeClient(
      fetch,
      async (units, operation, success, message) => {
        consumed += units;
        await prisma.apiUsage.create({ data: { provider: "youtube", operation, units, success, message } });
      },
      (units) => {
        if (consumed + units > daily) {
          throw new YouTubeApiError("The daily YouTube quota budget would be exceeded by the next request.", "QUOTA");
        }
      },
    );
    return client;
  };
  const reference = parseYouTubeReference(row.channelUrl || row.videoUrl || row.channelId || "");
  if (!channelId && reference.channelId) channelId = reference.channelId;
  if (!channelId && (reference.videoId || reference.handle)) {
    if (reference.videoId) channelId = await (await youtube()).channelIdForVideo(reference.videoId);
    if (!channelId && reference.handle) {
      const channel = await (await youtube()).channelForHandle(reference.handle);
      channelId = channel?.id ?? null;
      resolvedName = resolvedName || channel?.title || null;
      description = channel?.description ?? null;
      thumbnailUrl = channel?.thumbnailUrl ?? null;
      handle = channel?.customUrl ?? reference.handle;
      keywords = channel?.keywords ?? [];
      resolvedCountry = resolvedCountry || channel?.country || null;
      detailsLoaded = Boolean(channel);
    }
  }
  if (!channelId) throw new Error("Could not determine a YouTube channel id");
  handle = handle ?? reference.handle ?? null;

  /** Contact columns the build already crawled: written as-is, so no second crawl. */
  const supplied = {
    instagram: socialUrl(row.instagramUrl),
    twitter: socialUrl(row.twitterUrl),
    tiktok: socialUrl(row.tiktokUrl),
  };

  const existing = await prisma.creator.findUnique({ where: { youtubeChannelId: channelId } });
  const storedCriteria = existing ? criteriaOf(existing) : null;
  // ICP is needed for new channels, for existing channels without one, and when UPDATE refreshes them.
  const needsIcp = !existing?.channelIcp || strategy === "UPDATE";
  if ((needsIcp || !resolvedCountry) && !detailsLoaded) {
    // Description/keywords for ICP, and About-panel country when the CSV omitted it.
    const [channel] = await (await youtube()).listChannels([channelId]);
    if (channel) {
      resolvedName = resolvedName || channel.title || null;
      description = channel.description || description;
      thumbnailUrl = thumbnailUrl ?? channel.thumbnailUrl;
      handle = handle ?? channel.customUrl;
      keywords = channel.keywords;
      resolvedCountry = resolvedCountry || channel.country || null;
    }
  }
  const icpSource = {
    id: channelId,
    title: resolvedName || channelId,
    description: description ?? "",
    keywords,
    country: resolvedCountry,
  };
  const icp = needsIcp ? await channelIcpFor(icpSource) : null;
  const domain = icp
    ? await channelDomainFor({
        id: icpSource.id,
        title: icpSource.title,
        description: icpSource.description,
        keywords: icpSource.keywords,
      }, icp)
    : null;

  if (existing && strategy === "SKIP") {
    /* A duplicate keeps what it has; the CSV only fills a column still empty. */
    const keepSupplied = {
      ...(supplied.instagram && !existing.instagramUrl ? { instagramUrl: supplied.instagram } : {}),
      ...(supplied.twitter && !existing.twitterUrl ? { twitterUrl: supplied.twitter } : {}),
      ...(supplied.tiktok && !existing.tiktokUrl ? { tiktokUrl: supplied.tiktok } : {}),
    };
    if (icp || Object.keys(keepSupplied).length > 0) {
      await prisma.creator.update({
        where: { id: existing.id },
        data: {
          ...keepSupplied,
          channelIcp: icp ?? undefined,
          ...(domain ? { channelDomain: domain } : {}),
        },
      });
    }
    await prisma.dedupEvent.create({ data: { kind: "channel", key: channelId, source: "csv-import" } });
    const { rememberCreatorEmbedding } = await import("@/lib/icp/vector-search");
    await rememberCreatorEmbedding(existing.id).catch((error) => {
      logger.warn("channel embedding skipped", {
        creatorId: existing.id,
        message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
      });
    });
    await fillMissingMatchCriteria(await youtube(), existing.id, channelId, storedCriteria);
    if (row.email) {
      const assessment = assessEmail(row.email);
      if (assessment.validSyntax && !assessment.placeholder) {
        const existingEmail = await prisma.emailContact.findUnique({
          where: { creatorId_normalizedEmail: { creatorId: existing.id, normalizedEmail: assessment.normalized } },
        });
        if (!existingEmail) {
          await prisma.emailContact.create({
            data: {
              creatorId: existing.id,
              emailAddress: assessment.normalized,
              normalizedEmail: assessment.normalized,
              sourceType: "CSV_IMPORT",
              extractionMethod: "CSV_COLUMN",
              confidenceStatus: "MEDIUM",
              verificationStatus: "SYNTAX_VALID",
              isGenericInbox: assessment.genericInbox,
              provenanceNote: provenanceNote("CSV_IMPORT"),
            },
          });
          await prisma.creator.update({ where: { id: existing.id }, data: { emailSearchStatus: "FOUND" } });
        }
      }
    }
    await discoverContactIfMissing(existing.id);
    if (await discardCreatorIfUnreachable(existing.id)) {
      throw new Error("No usable public contact (email or social). The channel was not kept.");
    }
    return { creatorId: existing.id, duplicate: true, hasEmail: await creatorHasUsableEmail(existing.id) };
  }

  const website = row.websiteUrl ? assertPublicHttpUrl(row.websiteUrl).toString() : null;
  const createData = {
    youtubeChannelId: channelId,
    channelName: resolvedName || existing?.channelName || channelId,
    channelHandle: handle,
    channelUrl: row.channelUrl || `https://www.youtube.com/channel/${channelId}`,
    description,
    country: resolvedCountry,
    subscriberCount: row.subscriberCount,
    subscriberVisibility: row.subscriberCount == null ? ("UNAVAILABLE" as const) : ("PUBLIC" as const),
    thumbnailUrl,
    officialWebsiteUrl: website,
    websiteStatus: website ? ("FOUND" as const) : ("UNKNOWN" as const),
    websiteEvidence: website ? "Website URL supplied in the imported CSV." : null,
    ...(supplied.instagram ? { instagramUrl: supplied.instagram } : {}),
    ...(supplied.twitter ? { twitterUrl: supplied.twitter } : {}),
    ...(supplied.tiktok ? { tiktokUrl: supplied.tiktok } : {}),
    discoverySource: "CSV_IMPORT" as const,
    discoveredAt: new Date(),
    channelIcp: icp ?? undefined,
    channelDomain: domain ?? undefined,
  };

  let creatorId: string;
  let duplicate = false;
  if (!existing) {
    try {
      const created = await prisma.creator.create({ data: createData });
      creatorId = created.id;
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      duplicate = true;
      const raced = await prisma.creator.findUniqueOrThrow({ where: { youtubeChannelId: channelId } });
      creatorId = raced.id;
    }
  } else {
    duplicate = true;
    await prisma.dedupEvent.create({ data: { kind: "channel", key: channelId, source: "csv-import" } });
    const merged = strategy === "MERGE"
      ? {
          channelName: existing.channelName || createData.channelName,
          country: existing.country ?? createData.country,
          officialWebsiteUrl: existing.officialWebsiteUrl ?? website,
          websiteStatus: existing.officialWebsiteUrl ? existing.websiteStatus : createData.websiteStatus,
          subscriberCount: existing.subscriberCount ?? createData.subscriberCount,
          subscriberVisibility: existing.subscriberCount == null ? createData.subscriberVisibility : existing.subscriberVisibility,
          channelUrl: existing.channelUrl || createData.channelUrl,
        }
      : {
          channelName: createData.channelName,
          channelUrl: createData.channelUrl,
          country: createData.country,
          subscriberCount: createData.subscriberCount,
          subscriberVisibility: createData.subscriberVisibility,
          officialWebsiteUrl: website ?? existing.officialWebsiteUrl,
          websiteStatus: website ? ("FOUND" as const) : existing.websiteStatus,
          websiteEvidence: website ? createData.websiteEvidence : existing.websiteEvidence,
        };
    await prisma.creator.update({
      where: { id: existing.id },
      data: {
        ...merged,
        ...(supplied.instagram && !existing.instagramUrl ? { instagramUrl: supplied.instagram } : {}),
        ...(supplied.twitter && !existing.twitterUrl ? { twitterUrl: supplied.twitter } : {}),
        ...(supplied.tiktok && !existing.tiktokUrl ? { tiktokUrl: supplied.tiktok } : {}),
        channelIcp: icp ?? undefined,
        ...(domain ? { channelDomain: domain } : {}),
      },
    });
    creatorId = existing.id;
  }

  if (row.email) {
    const assessment = assessEmail(row.email);
    if (assessment.validSyntax && !assessment.placeholder) {
      const existingEmail = await prisma.emailContact.findUnique({
        where: { creatorId_normalizedEmail: { creatorId, normalizedEmail: assessment.normalized } },
      });
      if (existingEmail) {
        await prisma.dedupEvent.create({ data: { kind: "email", key: `${creatorId}:${assessment.normalized}`, source: "csv-import" } });
      } else {
        await prisma.emailContact.create({
          data: {
            creatorId,
            emailAddress: assessment.normalized,
            normalizedEmail: assessment.normalized,
            sourceType: "CSV_IMPORT",
            extractionMethod: "CSV_COLUMN",
            confidenceStatus: "MEDIUM",
            verificationStatus: "SYNTAX_VALID",
            isGenericInbox: assessment.genericInbox,
            provenanceNote: provenanceNote("CSV_IMPORT"),
          },
        });
        await prisma.creator.update({ where: { id: creatorId }, data: { emailSearchStatus: "FOUND" } });
      }
    }
  }

  await discoverContactIfMissing(creatorId);
  if (await discardCreatorIfUnreachable(creatorId)) {
    throw new Error("No usable public contact (email or social). The channel was not kept.");
  }

  const { rememberCreatorEmbedding } = await import("@/lib/icp/vector-search");
  await rememberCreatorEmbedding(creatorId).catch((error) => {
    logger.warn("channel embedding skipped", {
      creatorId,
      message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
    });
  });
  await fillMissingMatchCriteria(await youtube(), creatorId, channelId, storedCriteria);
  return { creatorId, duplicate, hasEmail: await creatorHasUsableEmail(creatorId) };
}

/** Same public crawl as Email Finder / Discover, when the CSV row had no contact. */
async function discoverContactIfMissing(creatorId: string) {
  const creator = await prisma.creator.findUnique({
    where: { id: creatorId },
    select: {
      description: true,
      channelUrl: true,
      officialWebsiteUrl: true,
      instagramUrl: true,
      twitterUrl: true,
      tiktokUrl: true,
      emails: {
        where: {
          emailAddress: { not: "" },
          verificationStatus: { notIn: ["INVALID", "NOT_FOUND"] },
        },
        select: { id: true },
        take: 1,
      },
    },
  });
  if (!creator) return;
  if (
    creator.emails.length > 0
    || (creator.instagramUrl && creator.instagramUrl.trim())
    || (creator.twitterUrl && creator.twitterUrl.trim())
    || (creator.tiktokUrl && creator.tiktokUrl.trim())
  ) {
    return;
  }

  try {
    const outcome = await contactDiscoveryService().discover({
      description: creator.description,
      channelUrl: creator.channelUrl,
      existingWebsite: creator.officialWebsiteUrl,
    });
    await applyEmailOutcome(creatorId, outcome.website, outcome.emails, outcome.socials);
  } catch (error) {
    logger.warn("csv import contact discovery skipped", {
      creatorId,
      message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
    });
  }
}

function criteriaOf(creator: {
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
    contentCountries: creator.contentCountries,
    languageReadVersion: creator.languageReadVersion,
    averageViews: creator.averageViews,
    lastActiveAt: creator.lastActiveAt,
    recentPublicVideos: creator.recentPublicVideos,
    publishesLongForm: creator.publishesLongForm,
    publishesShorts: creator.publishesShorts,
  };
}
