import { prisma } from "@/lib/db";
import { createYouTubeClient, YouTubeApiError, type CatalogClient, type YouTubeFetch } from "@/lib/youtube/client";
import { readCatalogSource } from "@/lib/youtube/catalog-source";
import { createInvidiousClient, invidiousInstance } from "@/lib/youtube/invidious";
import { youtubeQuotaDayStart } from "@/lib/youtube/quota-day";

/**
 * The catalog reader for this install: Invidious when Settings chose it and an
 * instance is configured, the YouTube Data API otherwise.
 *
 * Both paths return the same `CatalogClient`, so a caller never branches on
 * which one it got. The fetch is passed in so a run can hand it a paced
 * wrapper (`createCallPacer`) and cap its own request rate.
 *
 * `readCountry` only concerns Invidious: it has no country in the channel JSON
 * and reads the public About tab for it. Skip it when the caller already knows
 * the country, or the read is two extra requests per channel.
 */
export async function createCatalogClient(
  fetchImpl: YouTubeFetch = fetch,
  options?: { readCountry?: boolean },
): Promise<CatalogClient> {
  if ((await readCatalogSource()) === "invidious") {
    const origin = invidiousInstance(process.env.INVIDIOUS_INSTANCE);
    if (origin) {
      return createInvidiousClient(origin, fetchImpl, undefined, {
        readCountry: options?.readCountry !== false,
      });
    }
  }

  const daily = Number(process.env.YOUTUBE_DAILY_QUOTA || 10000);
  /* Read per caller, so concurrent callers can each pass this check on the same
     total — an overshoot bounded by the worker count times one call, far below
     the budget. What matters is that a run stops at the wall instead of
     running past it for hours. */
  const used = await prisma.apiUsage.aggregate({
    _sum: { units: true },
    where: { provider: "youtube", createdAt: { gte: youtubeQuotaDayStart() } },
  });
  let consumed = used._sum.units ?? 0;

  return createYouTubeClient(
    fetchImpl,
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
}
