import "../lib/load-env";
import { prisma } from "../lib/db";
import { paceYouTubeFetch, SEARCH_REQUEST_GAP_MS } from "../lib/jobs/fill-pool";
import { createYouTubeClient, YouTubeApiError } from "../lib/youtube/client";
import { readCatalogSource } from "../lib/youtube/catalog-source";
import { createInvidiousClient, invidiousInstance } from "../lib/youtube/invidious";
import { youtubeQuotaDayStart } from "../lib/youtube/quota-day";

/**
 * Fill Creator.country for rows stored without a YouTube country.
 *
 * Invidious: About-tab browse (no Data API quota).
 * YouTube: channels.list snippet.country.
 *
 * Usage:
 *   npx tsx scripts/backfill-creator-countries.ts
 *   npx tsx scripts/backfill-creator-countries.ts --limit=100
 *
 * Channels that still have no declared country stay in the DB with country null
 * (discover no longer adds new empty ones). Re-run later if InnerTube was flaky.
 */

const BATCH = 20;

function takeLimit(): number {
  const flagged = process.argv.find((arg) => arg.startsWith("--limit="))?.slice("--limit=".length);
  const bare = process.argv.slice(2).find((arg) => /^\d+$/.test(arg));
  const parsed = Number(flagged ?? bare);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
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
  const since = youtubeQuotaDayStart();
  const used = await prisma.apiUsage.aggregate({
    _sum: { units: true },
    where: { provider: "youtube", createdAt: { gte: since } },
  });
  let consumed = used._sum.units ?? 0;
  console.log(`youtube units already today: ${consumed}/${daily}`);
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

async function main() {
  const limit = takeLimit();
  const creators = await prisma.creator.findMany({
    where: { country: null, hidden: false },
    select: { id: true, youtubeChannelId: true, channelName: true },
    orderBy: { discoveredAt: "desc" },
    ...(limit ? { take: limit } : {}),
  });
  console.log(`${creators.length} creator(s) without a declared country`);
  if (creators.length === 0) return;

  const client = await openClient();
  let filled = 0;
  let stillEmpty = 0;
  let missing = 0;
  let stopped = false;

  for (let index = 0; index < creators.length && !stopped; index += BATCH) {
    const batch = creators.slice(index, index + BATCH);
    let channels;
    try {
      channels = await client.listChannels(batch.map((row) => row.youtubeChannelId));
    } catch (error) {
      if (quotaError(error)) {
        console.warn("stopped: YouTube quota");
        stopped = true;
        break;
      }
      throw error;
    }
    const byId = new Map(channels.map((channel) => [channel.id, channel]));
    for (const creator of batch) {
      const channel = byId.get(creator.youtubeChannelId);
      if (!channel) {
        missing += 1;
        continue;
      }
      const code = channel.country?.trim().toUpperCase() || null;
      if (!code) {
        stillEmpty += 1;
        continue;
      }
      await prisma.creator.update({
        where: { id: creator.id },
        data: { country: code, lastMetadataSyncAt: new Date() },
      });
      filled += 1;
    }
    console.log(`progress ${Math.min(index + BATCH, creators.length)}/${creators.length} (filled ${filled})`);
  }

  console.log(
    `done: ${filled} filled, ${stillEmpty} still empty (no About/API country), ${missing} not returned${stopped ? ", stopped on quota" : ""}`,
  );
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "backfill failed");
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
