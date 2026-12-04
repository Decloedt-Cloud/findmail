import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "fs";
import path from "path";
import { toCsv } from "@/lib/csv";
import { EMPTY_CONTACT, hasUsableContact, probeContact, type ProbedContact } from "@/lib/creators/contact-probe";
import { prisma } from "@/lib/db";
import { DISCOVERY_DOMAINS } from "@/lib/discovery-catalog";
import { ICP_MAX_SUBSCRIBERS, ICP_MIN_SUBSCRIBERS } from "@/lib/icp/audience";
import {
  patchIcpBuildProgress,
  writeIcpBuildProgress,
  type IcpBuildProgress,
} from "@/lib/imports/icp-build-progress";
import { queueStagedImport } from "@/lib/imports/queue-staged";
import { JobCancelled, isCancelled, markRunning, throwIfCancelled } from "@/lib/jobs/progress";
import { enqueueProcessingJob } from "@/lib/jobs/queue";
import { logger } from "@/lib/logger";
import { paths } from "@/lib/paths";
import {
  createYouTubeClient,
  matchesSubscriberRange,
  type CatalogClient,
  type YouTubeChannel,
} from "@/lib/youtube/client";
import { createInvidiousClient, invidiousInstance } from "@/lib/youtube/invidious";

const DEFAULT_OUT = path.join(paths.stagedImports, "icp-import.csv");
const TAXONOMY_QUERIES = DISCOVERY_DOMAINS.map((domain) => domain.query);
const YOUTUBE_GAP_MS = 400;
const DEFAULT_INVIDIOUS_GAP_MS = 500;
const FLUSH_EVERY = 25;
const PROGRESS_LOG_MS = 2_000;

export type BuildIcpCsvPayload = {
  source?: "auto" | "invidious" | "youtube";
  gapMs?: number;
  pages?: number;
  region?: string;
  noImport?: boolean;
  includeExisting?: boolean;
  queries?: string[];
  outPath?: string;
  /**
   * Keep only channels with a usable public contact. Default on: the import
   * deletes a channel that has none, so a row without one is wasted work.
   * `ICP_REQUIRE_CONTACT=0` turns the crawl off and writes every ICP-band row.
   */
  requireContact?: boolean;
};

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readPayload(raw: unknown): BuildIcpCsvPayload {
  if (!raw || typeof raw !== "object") return {};
  return raw as BuildIcpCsvPayload;
}

function resolveClient(source: BuildIcpCsvPayload["source"]): {
  client: CatalogClient;
  label: string;
  invidious: boolean;
} {
  const mode = (source ?? "auto").toLowerCase();
  const origin = invidiousInstance(process.env.INVIDIOUS_INSTANCE);
  if (mode === "invidious" || (mode === "auto" && origin)) {
    if (!origin) {
      throw new Error("INVIDIOUS_INSTANCE is missing or invalid. Set it in .env.");
    }
    // readCountry defaults on — same rule as Discover: no About country → not kept.
    return {
      client: createInvidiousClient(origin, fetch),
      label: `invidious:${origin}`,
      invidious: true,
    };
  }
  return {
    client: createYouTubeClient(fetch),
    label: "youtube-data-api",
    invidious: false,
  };
}

function channelUrlOf(channel: YouTubeChannel): string {
  const handle = channel.customUrl?.replace(/^@/, "") || "";
  return handle
    ? `https://www.youtube.com/@${handle}`
    : `https://www.youtube.com/channel/${channel.id}`;
}

/**
 * A row carries the contact the build already crawled. The import writes that
 * contact straight onto the creator, so it never pays a second crawl — and a
 * channel that has none never reaches the CSV at all.
 */
function channelRow(channel: YouTubeChannel, contact: ProbedContact): unknown[] {
  return [
    channel.id,
    channel.title,
    channelUrlOf(channel),
    channel.country ?? "",
    channel.subscriberCount ?? "",
    contact.email ?? "",
    contact.websiteUrl ?? "",
    contact.instagram ?? "",
    contact.twitter ?? "",
    contact.tiktok ?? "",
  ];
}

const CSV_HEADERS = [
  "channel_id",
  "channel_name",
  "channel_url",
  "country",
  "subscriber_count",
  "email",
  "website_url",
  "instagram_url",
  "twitter_url",
  "tiktok_url",
];

function writeCsv(outPath: string, rows: unknown[][]) {
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, toCsv(CSV_HEADERS, rows), "utf8");
}

/** Queue at most one BUILD_ICP_CSV at a time (cron-safe). */
export async function ensureBuildIcpCsvJob(
  payload: BuildIcpCsvPayload = {},
): Promise<{ id: string; created: boolean }> {
  const active = await prisma.processingJob.findFirst({
    where: { type: "BUILD_ICP_CSV", status: { in: ["QUEUED", "RUNNING"] } },
    select: { id: true },
    orderBy: { createdAt: "desc" },
  });
  if (active) return { id: active.id, created: false };

  const job = await prisma.processingJob.create({
    data: {
      type: "BUILD_ICP_CSV",
      name: "Build ICP import CSV",
      payload,
    },
  });
  await enqueueProcessingJob(job.id);
  return { id: job.id, created: true };
}

export async function runBuildIcpCsv(jobId: string) {
  const job = await prisma.processingJob.findUnique({ where: { id: jobId } });
  if (!job) throw new Error("Build ICP CSV job is missing");
  if (!(await markRunning(jobId))) return;

  const payload = readPayload(job.payload);
  const queries = Array.isArray(payload.queries)
    ? payload.queries.map((q) => String(q).trim()).filter(Boolean)
    : [];
  const useTaxonomy = queries.length === 0;
  const searchQueries = useTaxonomy ? TAXONOMY_QUERIES : queries;
  const region = payload.region?.trim().toUpperCase() || undefined;
  const defaultPages = useTaxonomy ? 1 : 2;
  const pages = Math.max(1, Math.min(10, Number(payload.pages) || defaultPages));
  const outPath = path.resolve(payload.outPath?.trim() || DEFAULT_OUT);
  const noImport = Boolean(payload.noImport);
  const includeExisting = Boolean(payload.includeExisting);
  /**
   * Contact is the bar the import will hold the row to anyway. Filtering here
   * means the CSV only names channels that can actually be kept.
   */
  const requireContact = payload.requireContact ?? process.env.ICP_REQUIRE_CONTACT !== "0";

  const existing = includeExisting
    ? new Set<string>()
    : new Set(
        (
          await prisma.creator.findMany({ select: { youtubeChannelId: true } })
        ).map((row) => row.youtubeChannelId),
      );

  const { client, label, invidious } = resolveClient(payload.source);
  const gapFromPayload = Number(payload.gapMs);
  const gapFromEnv = Number(process.env.ICP_INVIDIOUS_GAP_MS || "");
  const gapMs = invidious
    ? Number.isFinite(gapFromPayload) && gapFromPayload >= 0
      ? Math.min(10_000, gapFromPayload)
      : Number.isFinite(gapFromEnv) && gapFromEnv >= 0
        ? Math.min(10_000, gapFromEnv)
        : DEFAULT_INVIDIOUS_GAP_MS
    : YOUTUBE_GAP_MS;

  let ui: IcpBuildProgress = {
    status: "running",
    phase: "starting",
    source: label,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    message: "Starting ICP CSV build…",
  };
  writeIcpBuildProgress(ui);

  logger.info("icp csv build started", {
    jobId,
    source: label,
    queries: searchQueries.length,
    pages,
    gapMs,
    requireContact,
  });

  try {
    await throwIfCancelled(jobId);
    ui = patchIcpBuildProgress(ui, {
      phase: "search",
      message: "Searching channels…",
      search: { queriesDone: 0, queriesTotal: searchQueries.length, candidates: 0 },
    });

    /**
     * Channel id → subscribers as the search reported them (null when unknown).
     * Invidious fills it in, so an out-of-band channel is dropped before the
     * per-channel browse it would otherwise pay for.
     */
    const candidates = new Map<string, number | null>();
    for (let qi = 0; qi < searchQueries.length; qi += 1) {
      await throwIfCancelled(jobId);
      const query = searchQueries[qi]!;
      let pageToken: string | undefined;
      for (let page = 0; page < pages; page += 1) {
        await throwIfCancelled(jobId);
        try {
          const result = await client.search({
            query,
            type: "channel",
            regionCode: region,
            maxResults: 50,
            pageToken,
            order: "relevance",
          });
          for (const item of result.items) {
            if (existing.has(item.channelId)) continue;
            const known = candidates.get(item.channelId);
            // Keep a count already learned; a later query may omit it.
            if (known == null) candidates.set(item.channelId, item.subscriberCount ?? null);
          }
          pageToken = result.nextPageToken;
        } catch (error) {
          logger.warn("icp csv search failed", {
            jobId,
            query,
            page: page + 1,
            message: error instanceof Error ? error.message : String(error),
          });
          break;
        }
        await sleep(gapMs);
        if (!pageToken) break;
      }

      ui = patchIcpBuildProgress(ui, {
        phase: "search",
        message: `Searching… ${qi + 1}/${searchQueries.length}`,
        search: {
          queriesDone: qi + 1,
          queriesTotal: searchQueries.length,
          candidates: candidates.size,
        },
      });
      // Search phase: progress 0–40%
      const searchPct = Math.round(((qi + 1) / searchQueries.length) * 40);
      await prisma.processingJob.update({
        where: { id: jobId },
        data: {
          processedRecords: qi + 1,
          totalRecords: searchQueries.length,
          progress: searchPct,
          duplicatesPrevented: existing.size > 0 ? existing.size : job.duplicatesPrevented,
        },
      });
    }

    await throwIfCancelled(jobId);
    const ids = [...candidates.keys()];
    const rows: unknown[][] = [];
    const seen = new Set<string>();
    let failed = 0;
    let outOfBand = 0;
    let missingCountry = 0;
    let noContact = 0;
    let contactUnknown = 0;
    let lastFlush = 0;
    let lastProgressMs = 0;
    const enrichStarted = Date.now();

    ui = patchIcpBuildProgress(ui, {
      phase: "enrich",
      message: `Enriching ${ids.length} candidates…`,
      enrich: {
        done: 0,
        total: ids.length,
        inCsv: 0,
        outOfBand: 0,
        missingCountry: 0,
        noContact: 0,
        errors: 0,
        pct: ids.length === 0 ? 100 : 0,
      },
    });

    await prisma.processingJob.update({
      where: { id: jobId },
      data: {
        totalRecords: Math.max(ids.length, 1),
        processedRecords: 0,
        progress: 40,
        failureCount: 0,
        successCount: 0,
      },
    });

    const publish = async (done: number, force = false) => {
      const now = Date.now();
      if (!force && now - lastProgressMs < PROGRESS_LOG_MS && done < ids.length) return;
      lastProgressMs = now;
      const enrichPct = ids.length === 0 ? 100 : Math.min(100, Math.round((done / ids.length) * 100));
      const overall = ids.length === 0 ? 95 : 40 + Math.round(enrichPct * 0.55);
      const elapsedMs = Date.now() - enrichStarted;
      const perItem = done > 0 ? elapsedMs / done : 0;
      const etaMs = perItem > 0 ? (ids.length - done) * perItem : 0;
      const eta =
        etaMs <= 0
          ? "—"
          : etaMs < 60_000
            ? `~${Math.max(1, Math.round(etaMs / 1000))}s left`
            : `~${(etaMs / 60_000).toFixed(1)}m left`;
      const message =
        `enrich ${done}/${ids.length} (${enrichPct}%) · in CSV: ${rows.length}` +
        ` · out of band: ${outOfBand} · no country: ${missingCountry} · no contact: ${noContact} · errors: ${failed} · ${eta}`;
      ui = patchIcpBuildProgress(ui, {
        phase: "enrich",
        message,
        enrich: {
          done,
          total: ids.length,
          inCsv: rows.length,
          outOfBand,
          missingCountry,
          noContact,
          errors: failed,
          pct: enrichPct,
        },
      });
      await prisma.processingJob.update({
        where: { id: jobId },
        data: {
          processedRecords: done,
          totalRecords: Math.max(ids.length, 1),
          progress: overall,
          successCount: rows.length,
          failureCount: failed,
        },
      });
    };

    for (let i = 0; i < ids.length; i += 1) {
      await throwIfCancelled(jobId);
      const id = ids[i]!;
      const batch = invidious ? [id] : ids.slice(i, i + 50);
      if (!invidious && i % 50 !== 0) continue;

      // The search already reported this channel outside the band: drop it now
      // instead of paying a browse for a row the subscriber check would discard.
      // Only Invidious reports the count, and there each id is its own batch —
      // so skipping a row can never drop a batch-mate with it.
      if (invidious) {
        const knownSubscribers = candidates.get(id);
        if (
          knownSubscribers != null &&
          !matchesSubscriberRange("PUBLIC", knownSubscribers, ICP_MIN_SUBSCRIBERS, ICP_MAX_SUBSCRIBERS)
        ) {
          outOfBand += 1;
          await publish(Math.min(i + batch.length, ids.length));
          continue;
        }
      }

      let channels: YouTubeChannel[] = [];
      try {
        channels = await client.listChannels(batch);
      } catch (error) {
        failed += batch.length;
        logger.warn("icp csv listChannels failed", {
          jobId,
          at: i + 1,
          channelId: batch[0],
          message: error instanceof Error ? error.message : String(error),
        });
        await sleep(gapMs * 2);
        await publish(Math.min(i + batch.length, ids.length), true);
        continue;
      }

      await sleep(gapMs);

      for (const channel of channels) {
        if (seen.has(channel.id)) continue;
        if (
          !matchesSubscriberRange(
            channel.subscriberVisibility,
            channel.subscriberCount,
            ICP_MIN_SUBSCRIBERS,
            ICP_MAX_SUBSCRIBERS,
          )
        ) {
          outOfBand += 1;
          continue;
        }
        // Same as Discover: declared About-panel country required — empty is dropped.
        if (!channel.country?.trim()) {
          missingCountry += 1;
          continue;
        }
        seen.add(channel.id);

        /* No contact, no row: the import would delete this channel anyway. */
        let contact: ProbedContact = EMPTY_CONTACT;
        let probeFailed = false;
        if (requireContact) {
          try {
            contact = await probeContact({
              description: channel.description || null,
              channelUrl: channelUrlOf(channel),
            });
          } catch (error) {
            // A crawl that broke is not proof the channel is unreachable: keep it
            // and let the import decide, rather than losing a good creator.
            probeFailed = true;
            logger.warn("icp csv contact probe failed", {
              jobId,
              channelId: channel.id,
              message: error instanceof Error ? error.message.slice(0, 300) : String(error),
            });
          }
          if (probeFailed) contactUnknown += 1;
          else if (!hasUsableContact(contact)) {
            noContact += 1;
            continue;
          }
        }
        rows.push(channelRow(channel, contact));
      }

      const done = Math.min(i + batch.length, ids.length);
      if (rows.length - lastFlush >= FLUSH_EVERY) {
        writeCsv(outPath, rows);
        lastFlush = rows.length;
      }
      await publish(done);
    }

    await publish(ids.length, true);
    await throwIfCancelled(jobId);

    if (rows.length === 0) {
      try {
        if (existsSync(outPath)) unlinkSync(outPath);
      } catch {
        // ignore
      }
      const emptyMsg =
        `No keepable rows (out of band: ${outOfBand}, no country: ${missingCountry}, no contact: ${noContact}, lookup errors: ${failed}).`;
      patchIcpBuildProgress(ui, {
        status: "empty",
        phase: "done",
        message: emptyMsg,
        rowCount: 0,
        enrich: {
          done: ids.length,
          total: ids.length,
          inCsv: 0,
          outOfBand,
          missingCountry,
          noContact,
          errors: failed,
          pct: 100,
        },
      });
      await prisma.processingJob.update({
        where: { id: jobId },
        data: {
          status: "COMPLETED",
          progress: 100,
          processedRecords: ids.length,
          totalRecords: Math.max(ids.length, 1),
          successCount: 0,
          failureCount: failed,
          errorSummary: emptyMsg,
          completedAt: new Date(),
        },
      });
      logger.info("icp csv build empty", { jobId, outOfBand, missingCountry, noContact, contactUnknown, failed });
      return;
    }

    ui = patchIcpBuildProgress(ui, {
      phase: "write",
      message: `Writing ${rows.length} channels to CSV…`,
      rowCount: rows.length,
    });
    writeCsv(outPath, rows);

    if (noImport) {
      patchIcpBuildProgress(ui, {
        status: "ready",
        phase: "done",
        message: `Wrote ${rows.length} rows — import skipped (noImport). Preview under On the server.`,
        rowCount: rows.length,
      });
      await prisma.processingJob.update({
        where: { id: jobId },
        data: {
          status: "COMPLETED",
          progress: 100,
          processedRecords: ids.length,
          totalRecords: Math.max(ids.length, 1),
          successCount: rows.length,
          failureCount: failed,
          completedAt: new Date(),
          errorSummary: null,
        },
      });
      logger.info("icp csv build ready (no import)", { jobId, rows: rows.length });
      return;
    }

    ui = patchIcpBuildProgress(ui, {
      phase: "queue",
      message: `Queueing import of ${rows.length} rows…`,
      rowCount: rows.length,
    });

    const queued = await queueStagedImport(path.basename(outPath));
    if (!queued) {
      patchIcpBuildProgress(ui, {
        status: "empty",
        phase: "done",
        message: "Staged CSV was empty after write — nothing to import.",
        rowCount: 0,
      });
      await prisma.processingJob.update({
        where: { id: jobId },
        data: {
          status: "COMPLETED",
          progress: 100,
          successCount: 0,
          completedAt: new Date(),
          errorSummary: "Staged CSV was empty after write.",
        },
      });
      return;
    }

    patchIcpBuildProgress(ui, {
      status: "queued",
      phase: "done",
      message: `Queued import of ${queued.rowCount} rows`,
      rowCount: queued.rowCount,
      queued: {
        rowCount: queued.rowCount,
        processingJobId: queued.processingJobId,
      },
    });

    await prisma.processingJob.update({
      where: { id: jobId },
      data: {
        status: "COMPLETED",
        progress: 100,
        processedRecords: ids.length,
        totalRecords: Math.max(ids.length, 1),
        successCount: queued.rowCount,
        failureCount: failed,
        completedAt: new Date(),
        errorSummary: null,
        payload: {
          ...payload,
          importJobId: queued.processingJobId,
          rowCount: queued.rowCount,
        },
      },
    });
    logger.info("icp csv build completed", {
      jobId,
      rows: queued.rowCount,
      noContact,
      contactUnknown,
      importJobId: queued.processingJobId,
    });
  } catch (error) {
    if (error instanceof JobCancelled || (await isCancelled(jobId))) {
      patchIcpBuildProgress(ui, {
        status: "failed",
        phase: "done",
        message: "ICP CSV build was cancelled.",
      });
      await prisma.processingJob.updateMany({
        where: { id: jobId, status: { in: ["QUEUED", "RUNNING", "CANCELLED"] } },
        data: {
          status: "CANCELLED",
          completedAt: new Date(),
          errorSummary: "Cancelled",
        },
      });
      logger.info("icp csv build cancelled", { jobId });
      return;
    }
    const message = error instanceof Error ? error.message : "ICP CSV build failed.";
    patchIcpBuildProgress(ui, {
      status: "failed",
      phase: "done",
      message,
    });
    await prisma.processingJob.update({
      where: { id: jobId },
      data: {
        status: "FAILED",
        errorSummary: message.slice(0, 800),
        completedAt: new Date(),
      },
    });
    throw error;
  }
}
