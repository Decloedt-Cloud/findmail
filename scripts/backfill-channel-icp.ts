import "../lib/load-env";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/db";
import { writeChannelDomain } from "../lib/icp/channel-domain";
import { writeChannelIcpDetailed } from "../lib/icp/channel-icp";
import { holdChannelIcp } from "../lib/icp/icp-hold";
import { rememberCreatorEmbedding } from "../lib/icp/vector-search";
import { createYouTubeClient, type YouTubeChannel } from "../lib/youtube/client";

/* Usage: npx tsx scripts/backfill-channel-icp.ts [limit]
 *
 * Computes the channel ICP for creators that have none, from any source. The ICP
 * describes an audience, so how the channel arrived (CSV, harvest, Hugging Face)
 * does not decide whether it can be described: a creator stored before the ICP
 * pass, or one whose write failed, is exactly as trustworthy a candidate.
 *
 * Unlike the hourly job, this script ignores `channelIcpHeldAt` on purpose: it is
 * run by hand, usually right after the reason a profile could not be written was
 * fixed. A successful write clears the hold.
 *
 * The vector matters as much as the profile: `channelSearchWhere` requires
 * `embedding IS NOT NULL`, so a channel with an ICP and no vector is countable
 * but never retrievable. Both are written here.
 */
const limit = Number(process.argv[2] || 0) || undefined;
const CONCURRENCY = 4;
const BATCH = 50;

async function main() {
  const creators = await prisma.creator.findMany({
    where: {
      /* Both spellings of "nothing stored": SQL NULL, and the JSON `null` a
         failed write can leave behind. Prisma's `not: DbNull` treats the JSON
         one as present, so reading only the SQL NULL would miss it. */
      OR: [
        { channelIcp: { equals: Prisma.DbNull } },
        { channelIcp: { equals: Prisma.JsonNull } },
      ],
    },
    select: { id: true, youtubeChannelId: true, channelName: true, description: true, country: true },
    orderBy: { discoveredAt: "asc" },
    take: limit,
  });
  console.log(`${creators.length} creator(s) without channel ICP`);
  if (creators.length === 0) return;

  const client = createYouTubeClient(fetch, async (units, operation, success, message) => {
    await prisma.apiUsage.create({ data: { provider: "youtube", operation, units, success, message } });
  });

  /* One channels.list call (1 unit) covers up to 50 channels. The read only
     refreshes the text: the stored description and keywords describe the
     audience on their own, so a quota stop must not lose the whole run. */
  const details = new Map<string, YouTubeChannel>();
  try {
    for (let i = 0; i < creators.length; i += BATCH) {
      const ids = creators.slice(i, i + BATCH).map((creator) => creator.youtubeChannelId);
      for (const channel of await client.listChannels(ids)) details.set(channel.id, channel);
    }
  } catch (error) {
    console.warn(`YouTube details unavailable, using the stored text: ${error instanceof Error ? error.message : "unknown"}`);
  }
  console.log(`YouTube details loaded for ${details.size}/${creators.length} channel(s)`);

  let done = 0;
  let fallback = 0;
  let failed = 0;
  let cursor = 0;

  async function worker() {
    while (cursor < creators.length) {
      const creator = creators[cursor++];
      const channel = details.get(creator.youtubeChannelId);
      const source = {
        id: creator.youtubeChannelId,
        title: channel?.title || creator.channelName,
        description: channel?.description || creator.description || "",
        keywords: channel?.keywords ?? [],
        country: channel?.country || creator.country,
      };
      try {
        const { profile, generated } = await writeChannelIcpDetailed(source);
        if (!generated) {
          /* No profile written, row parked: the keyword fallback is not an
             audience, and storing it would make the channel matchable on it. */
          fallback += 1;
          await holdChannelIcp(creator.id);
        } else {
          const domain = await writeChannelDomain({ ...source, channelIcp: profile });
          await prisma.creator.update({
            where: { id: creator.id },
            data: {
              channelIcp: profile,
              /* Cleared on success, so a row this run rescued stops appearing in the
                 held count. */
              channelIcpHeldAt: null,
              ...(domain ? { channelDomain: domain } : {}),
              ...(creator.description ? {} : { description: source.description || null }),
            },
          });
          /* Without the vector the channel is never returned by the ICP search:
             `channelSearchWhere` filters on `embedding IS NOT NULL`. */
          await rememberCreatorEmbedding(creator.id).catch((error: unknown) => {
            console.warn(`embedding skipped ${creator.youtubeChannelId}: ${error instanceof Error ? error.message : "unknown"}`);
          });
        }
      } catch (error) {
        failed += 1;
        console.error(`failed ${creator.youtubeChannelId}: ${error instanceof Error ? error.message : "unknown"}`);
      }
      done += 1;
      if (done % 25 === 0 || done === creators.length) {
        console.log(`progress ${done}/${creators.length} (held ${fallback}, failed ${failed})`);
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  console.log(`done: ${done - failed - fallback} saved, ${fallback} held for retry, ${failed} failed`);
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "backfill failed");
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
