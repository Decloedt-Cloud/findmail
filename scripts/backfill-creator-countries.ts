import "../lib/load-env";
import { prisma } from "../lib/db";
import { paceYouTubeFetch, SEARCH_REQUEST_GAP_MS } from "../lib/jobs/fill-pool";
import { createYouTubeClient, YouTubeApiError, type YouTubeFetch } from "../lib/youtube/client";
import { readCatalogSource } from "../lib/youtube/catalog-source";
import { invidiousInstance } from "../lib/youtube/invidious";
import { readDeclaredCountryDetailed } from "../lib/youtube/declared-country";
import { youtubeQuotaDayStart } from "../lib/youtube/quota-day";

/**
 * Fill Creator.country for rows stored without a YouTube country.
 *
 * Invidious catalog: YouTube /channel/…/about HTML (aboutChannelViewModel).
 * YouTube catalog: channels.list snippet.country.
 *
 * Usage:
 *   npx tsx scripts/backfill-creator-countries.ts
 *   npx tsx scripts/backfill-creator-countries.ts --limit=100
 *   npx tsx scripts/backfill-creator-countries.ts --limit=20 --verbose
 */

const BATCH = 20;

function takeLimit(): number {
  const flagged = process.argv.find((arg) => arg.startsWith("--limit="))?.slice("--limit=".length);
  const bare = process.argv.slice(2).find((arg) => /^\d+$/.test(arg));
  const parsed = Number(flagged ?? bare);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

function verbose(): boolean {
  return process.argv.includes("--verbose") || process.argv.includes("-v");
}

function quotaError(error: unknown): boolean {
  return error instanceof YouTubeApiError && error.code === "QUOTA";
}

async function openYouTubeClient() {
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

async function fillViaInvidious(
  creators: Array<{ id: string; youtubeChannelId: string; channelName: string }>,
  fetchImpl: YouTubeFetch,
  logVerbose: boolean,
  invidiousOrigin: string,
) {
  let filled = 0;
  let stillEmpty = 0;
  let unmapped = 0;
  let sampleLogged = 0;
  const unmappedLabels = new Set<string>();

  for (let index = 0; index < creators.length; index += 1) {
    const creator = creators[index];
    const { country, label, attempts } = await readDeclaredCountryDetailed(creator.youtubeChannelId, fetchImpl, {
      invidiousOrigin,
    });
    if (!country) {
      stillEmpty += 1;
      if (label) {
        unmapped += 1;
        unmappedLabels.add(label);
      }
      if (logVerbose && sampleLogged < 3) {
        sampleLogged += 1;
        const detail = attempts
          .map((a) => `${a.source}:${a.status ?? "err"}${a.error ? `/${a.error}` : ""}`)
          .join(", ");
        console.warn(
          `empty ${creator.youtubeChannelId} (${creator.channelName}): ${detail}` +
            (label ? ` [unmapped label ${JSON.stringify(label)}]` : ""),
        );
      }
    } else {
      await prisma.creator.update({
        where: { id: creator.id },
        data: { country, lastMetadataSyncAt: new Date() },
      });
      filled += 1;
      if (logVerbose && filled <= 5) {
        console.log(`filled ${creator.youtubeChannelId} → ${country}`);
      }
    }
    if ((index + 1) % BATCH === 0 || index + 1 === creators.length) {
      console.log(`progress ${index + 1}/${creators.length} (filled ${filled})`);
    }
  }

  return { filled, stillEmpty, unmapped, unmappedLabels: [...unmappedLabels].sort(), missing: 0, stopped: false };
}

async function fillViaYouTube(
  creators: Array<{ id: string; youtubeChannelId: string; channelName: string }>,
) {
  const client = await openYouTubeClient();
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

  return { filled, stillEmpty, missing, stopped };
}

async function main() {
  const limit = takeLimit();
  const logVerbose = verbose();
  const creators = await prisma.creator.findMany({
    where: { country: null, hidden: false },
    select: { id: true, youtubeChannelId: true, channelName: true },
    orderBy: { discoveredAt: "desc" },
    ...(limit ? { take: limit } : {}),
  });
  console.log(`${creators.length} creator(s) without a declared country`);
  if (creators.length === 0) return;

  const catalog = await readCatalogSource();
  let result: {
    filled: number;
    stillEmpty: number;
    missing: number;
    stopped: boolean;
    unmapped?: number;
    unmappedLabels?: string[];
  };

  if (catalog === "invidious") {
    const origin = invidiousInstance(process.env.INVIDIOUS_INSTANCE);
    if (!origin) {
      throw new Error("INVIDIOUS_INSTANCE is not configured");
    }
    console.log(`catalog source: invidious ${origin} (About panel via /channel/… HTML)`);
    result = await fillViaInvidious(
      creators,
      paceYouTubeFetch(fetch, SEARCH_REQUEST_GAP_MS),
      logVerbose,
      origin,
    );
  } else {
    console.log("catalog source: youtube");
    result = await fillViaYouTube(creators);
  }

  console.log(
    `done: ${result.filled} filled, ${result.stillEmpty} still empty (no About/API country), ${result.missing} not returned${result.stopped ? ", stopped on quota" : ""}`,
  );
  if (result.unmapped && result.unmapped > 0) {
    console.warn(
      `${result.unmapped} of them print a country YouTube spells differently from the ISO table: ` +
        `${result.unmappedLabels?.slice(0, 10).join(" · ") ?? ""}`,
    );
    console.warn("Add each of those labels to NAME_ALIASES in lib/youtube/declared-country.ts.");
  }
  if (result.filled === 0 && result.stillEmpty > 0) {
    console.warn("Hint: re-run with --verbose to see About-page status codes from the container.");
  }
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "backfill failed");
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
