import { Prisma } from "@prisma/client";
import "../lib/load-env";
import { prisma } from "../lib/db";
import { readSpokenLanguage, type SpokenLanguageRead } from "../lib/icp/confirm-spoken";
import {
  BACKFILL_HELD_RETRY_DAYS,
  backfillStillHeld,
  heldLastOrder,
  heldWaitingWhere,
  parkedRetryWhere,
} from "../lib/icp/backfill-priority";
import { AVERAGE_VIEWS_METHOD } from "../lib/youtube/metrics";
import { LANGUAGE_READ_VERSION } from "../lib/youtube/spoken-language";
import { paceYouTubeFetch, SEARCH_REQUEST_GAP_MS } from "../lib/jobs/fill-pool";
import { createYouTubeClient, YouTubeApiError } from "../lib/youtube/client";
import { readCatalogSource } from "../lib/youtube/catalog-source";
import { createInvidiousClient, invidiousInstance } from "../lib/youtube/invidious";
import { youtubeQuotaDayStart } from "../lib/youtube/quota-day";

// Usage: npm run db:backfill-languages -- 20
//        npm run db:backfill-languages -- 46 videos
//        npx tsx scripts/backfill-creator-languages.ts --limit=20
// The daily cron no longer caps the run: it may use the whole `YOUTUBE_DAILY_QUOTA`
// for the quota day, and stops there. Setting `YOUTUBE_BACKFILL_QUOTA` puts a lower
// cap back (the cron forwards it when the operator set one), for a reserve kept for
// interactive searches and matches. Either number counts every unit already recorded
// for the quota day, matching included. When Settings uses Invidious, the same lot
// runs without that cap.
// One read fills a missing language and, from the same videos, average views, the last public video, the format, and recent titles.
// A channel whose language is already current is read without comments. A short empty language read stays pending.
// `videos` reads only channels that already have a language and views but no stored recent videos.
// A channel that comes back inconclusive is marked `backfillHeldAt` and read *after*
// every channel nobody has read yet, then parked for BACKFILL_HELD_RETRY_DAYS
// (default 7) so it does not take the front of the queue — and the quota — every day.

const MAX_LOT = 200;

const languagePending = {
  OR: [{ languageCheckedAt: null }, { languageReadVersion: { lt: LANGUAGE_READ_VERSION } }],
};

const viewsPending = {
  OR: [{ averageViews: null }, { lastActiveAt: null }],
};

const videosPending = {
  languageCheckedAt: { not: null },
  languageReadVersion: { gte: LANGUAGE_READ_VERSION },
  averageViews: { not: null },
  lastActiveAt: { not: null },
  recentPublicVideos: { equals: Prisma.DbNull },
};

const pendingSignals = {
  OR: [languagePending, viewsPending, videosPending],
};

/**
 * A channel the backfill already read and could not settle is parked: it comes
 * after every channel never held, and is skipped for a retry window so the daily
 * loop reaches "remaining: 0" instead of re-reading it every lot.
 */
const heldWaiting = heldWaitingWhere();

const pendingWhere = {
  hidden: false,
  AND: [pendingSignals, heldWaiting],
};

const STATS_SAMPLE = 50;

function activityData(spoken: SpokenLanguageRead) {
  const published = spoken.lastActiveAt ? new Date(spoken.lastActiveAt) : null;
  const lastActiveAt = published && !Number.isNaN(published.getTime()) ? published : null;
  const formats = spoken.publishesLongForm != null || spoken.publishesShorts != null
    ? {
        ...(spoken.publishesLongForm != null ? { publishesLongForm: spoken.publishesLongForm } : {}),
        ...(spoken.publishesShorts != null ? { publishesShorts: spoken.publishesShorts } : {}),
      }
    : null;
  if (spoken.averageViews == null && !lastActiveAt && !formats && spoken.recentPublicVideos.length === 0) return null;
  return {
    ...(spoken.averageViews != null
      ? { averageViews: spoken.averageViews, averageViewsMethod: AVERAGE_VIEWS_METHOD }
      : {}),
    ...(lastActiveAt ? { lastActiveAt, recentVideoPublishedAt: lastActiveAt } : {}),
    ...(formats ?? {}),
    ...(spoken.recentPublicVideos.length ? { recentPublicVideos: spoken.recentPublicVideos } : {}),
  };
}

function takeLimit(): number {
  const flagged = process.argv.find((arg) => arg.startsWith("--limit="))?.slice("--limit=".length);
  const bare = process.argv.slice(2).find((arg) => /^\d+$/.test(arg));
  const parsed = Number(flagged ?? bare);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

function videosOnly(): boolean {
  return process.argv.includes("videos");
}

function quotaError(error: unknown): boolean {
  return error instanceof YouTubeApiError && error.code === "QUOTA";
}

async function openClient() {
  if ((await readCatalogSource()) === "invidious") {
    const origin = invidiousInstance(process.env.INVIDIOUS_INSTANCE);
    if (origin) {
      console.log(`catalog source: invidious ${origin}`);
      return createInvidiousClient(origin, paceYouTubeFetch(fetch, SEARCH_REQUEST_GAP_MS));
    }
  }
  console.log("catalog source: youtube");
  const daily = Number(process.env.YOUTUBE_DAILY_QUOTA || 10000);
  const backfillBudget = Number(process.env.YOUTUBE_BACKFILL_QUOTA || 0);
  const ceiling = backfillBudget > 0 ? Math.min(daily, backfillBudget) : daily;
  const since = youtubeQuotaDayStart();
  const used = await prisma.apiUsage.aggregate({
    _sum: { units: true },
    where: { provider: "youtube", createdAt: { gte: since } },
  });
  let consumed = used._sum.units ?? 0;
  /* Always print the wall, not only when a lower cap is set: with no cap the
     ceiling is the whole day, and the cron log must show the number it stops at. */
  console.log(
    `youtube units: ${consumed}/${ceiling} since ${since.toISOString()}` +
      (backfillBudget > 0 ? "" : " (full daily quota)"),
  );
  return createYouTubeClient(
    fetch,
    async (units, operation, success, message) => {
      consumed += units;
      await prisma.apiUsage.create({
        data: { provider: "youtube", operation, units, success, message: message?.slice(0, 300) },
      });
    },
    (units) => {
      if (consumed + units > ceiling) {
        throw new YouTubeApiError("The daily YouTube quota budget would be exceeded by the next request.", "QUOTA");
      }
    },
  );
}

async function main() {
  const requested = takeLimit();
  if (requested === 0 || requested > MAX_LOT) {
    console.error(`Usage: npm run db:backfill-languages -- <lot>`);
    console.error(`The lot is a number from 1 to ${MAX_LOT}.`);
    process.exitCode = 1;
    return;
  }

  const onlyVideos = videosOnly();
  const scope = onlyVideos ? { hidden: false, AND: [videosPending, heldWaiting] } : pendingWhere;
  const before = await prisma.creator.count({ where: scope });
  /* Work the retry window is holding back: counted so the log does not look like
     channels vanished, but excluded from `before` so the loop can finish. */
  const allPending = onlyVideos
    ? await prisma.creator.count({ where: { hidden: false, ...videosPending } })
    : await prisma.creator.count({ where: { hidden: false, ...pendingSignals } });
  const parked = Math.max(0, allPending - before);

  const rowSelect = {
    id: true,
    youtubeChannelId: true,
    languageCheckedAt: true,
    languageReadVersion: true,
  } as const;

  /**
   * One lot, in three passes (language, then views, then videos), each capped by
   * what is left. `gate` decides which side of the hold the rows come from.
   */
  const pick = async (limit: number, gate: Prisma.CreatorWhereInput) => {
    if (limit <= 0) return { rows: [], language: 0, views: 0, videos: 0 };
    const languageRows = onlyVideos
      ? []
      : await prisma.creator.findMany({
          where: { hidden: false, AND: [languagePending, gate] },
          orderBy: [heldLastOrder, { languageReadVersion: "asc" }, { id: "asc" }],
          take: limit,
          select: rowSelect,
        });
    const viewRows = !onlyVideos && languageRows.length < limit
      ? await prisma.creator.findMany({
          where: {
            hidden: false,
            languageCheckedAt: { not: null },
            languageReadVersion: { gte: LANGUAGE_READ_VERSION },
            ...(languageRows.length > 0 ? { id: { notIn: languageRows.map((row) => row.id) } } : {}),
            AND: [viewsPending, gate],
          },
          orderBy: [heldLastOrder, { id: "asc" }],
          take: limit - languageRows.length,
          select: rowSelect,
        })
      : [];
    const taken = [...languageRows, ...viewRows];
    const videoRows = taken.length < limit
      ? await prisma.creator.findMany({
          where: {
            hidden: false,
            ...(taken.length > 0 ? { id: { notIn: taken.map((row) => row.id) } } : {}),
            AND: [videosPending, gate],
          },
          orderBy: [heldLastOrder, { id: "asc" }],
          take: limit - taken.length,
          select: rowSelect,
        })
      : [];
    return {
      rows: [...taken, ...videoRows],
      language: languageRows.length,
      views: viewRows.length,
      videos: videoRows.length,
    };
  };

  /* Every channel nobody has read yet takes the lot first; a channel whose read
     already came back inconclusive only fills what is left. Doing it pass by pass
     would let a held language channel take the slot of a fresh views channel. */
  const fresh = await pick(requested, { backfillHeldAt: null });
  const retried = fresh.rows.length < requested
    ? await pick(requested - fresh.rows.length, parkedRetryWhere())
    : { rows: [], language: 0, views: 0, videos: 0 };

  const rows = [...fresh.rows, ...retried.rows];
  const languageCount = fresh.language + retried.language;
  const viewCount = fresh.views + retried.views;
  const videoCount = fresh.videos + retried.videos;
  const waiting = onlyVideos ? "recent videos" : "a language, views, or recent videos";
  console.log(
    `reading ${rows.length} of ${before} channel(s) waiting for ${waiting} (${languageCount} language, ${viewCount} views, ${videoCount} videos)`,
  );
  if (retried.rows.length > 0) {
    console.log(
      `retrying ${retried.rows.length} held channel(s): no channel never read was left in this lot.`,
    );
  }
  if (parked > 0) {
    console.log(
      `parked: ${parked} channel(s) already read and unsettled, retried in ${BACKFILL_HELD_RETRY_DAYS} day(s) — they are read after every channel not held.`,
    );
  }
  if (rows.length === 0) {
    console.log("updated: 0");
    console.log("remaining: 0");
    return;
  }

  const client = await openClient();
  let updated = 0;
  let held = 0;
  let skipped = 0;
  let stopped = false;
  for (const [index, row] of rows.entries()) {
    if (stopped) break;
    const languageDue = row.languageCheckedAt == null || row.languageReadVersion < LANGUAGE_READ_VERSION;
    try {
      const spoken = await readSpokenLanguage(
        client,
        row.youtubeChannelId,
        undefined,
        languageDue ? undefined : { comments: false, uploadSample: STATS_SAMPLE },
      );
      const activity = activityData(spoken);
      const languageSettled = languageDue && spoken.conclusive;
      /* Whether this read left the channel unsettled. Recorded on the row, so the
         next lot sorts it behind the channels nobody has read yet instead of
         starting with it again. */
      const heldNow = backfillStillHeld({
        languageDue,
        languageSettled,
        averageViews: spoken.averageViews,
        lastActiveAt: spoken.lastActiveAt,
        recentVideos: spoken.recentPublicVideos.length,
      });
      await prisma.creator.update({
        where: { id: row.id },
        data: {
          ...(languageSettled
            ? {
                language: spoken.language,
                languageCheckedAt: new Date(),
                languageReadVersion: LANGUAGE_READ_VERSION,
                ...(spoken.countries != null ? { contentCountries: spoken.countries } : {}),
              }
            : {}),
          ...(activity ?? {}),
          backfillHeldAt: heldNow ? new Date() : null,
        },
      });
      if (!languageSettled && !activity) {
        held += 1;
        console.log(`${index + 1}/${rows.length} ${row.youtubeChannelId} held`);
        continue;
      }
      updated += 1;
      if (languageDue && !spoken.conclusive) held += 1;
      const languageLabel = languageSettled ? spoken.language || "none" : languageDue ? "language held" : "language kept";
      const viewsLabel = spoken.averageViews != null || spoken.lastActiveAt ? "views" : "views held";
      const formatLabel = spoken.publishesLongForm != null || spoken.publishesShorts != null ? "format" : "format held";
      const videosLabel = spoken.recentPublicVideos.length ? "videos" : "videos held";
      if (!languageDue && spoken.recentPublicVideos.length === 0) held += 1;
      console.log(`${index + 1}/${rows.length} ${row.youtubeChannelId} ${languageLabel}, ${viewsLabel}, ${formatLabel}, ${videosLabel}`);
    } catch (error) {
      if (quotaError(error)) {
        stopped = true;
        break;
      }
      skipped += 1;
      console.error(`${row.youtubeChannelId} skipped`);
    }
  }

  const remaining = await prisma.creator.count({ where: scope });
  if (stopped) console.log("stopped: YouTube quota reached. Wait until the quota resets, then run the script again.");
  console.log(`updated: ${updated}`);
  if (held > 0) console.log(`held: ${held}`);
  if (skipped > 0) console.log(`skipped: ${skipped}`);
  console.log(`remaining: ${remaining}`);
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "backfill failed");
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
