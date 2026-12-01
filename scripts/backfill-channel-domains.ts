import "../lib/load-env";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/db";
import { writeChannelDomain } from "../lib/icp/channel-domain";

/**
 * Usage: npx tsx scripts/backfill-channel-domains.ts [limit]
 * Classifies the content domain for stored channels that already have an ICP.
 * Channels without a domain still go through DeepSeek at match time.
 */
const limit = Number(process.argv[2] || 0) || undefined;
const CONCURRENCY = 4;

async function main() {
  const creators = await prisma.creator.findMany({
    where: {
      channelIcp: { not: Prisma.DbNull },
      channelDomain: { equals: Prisma.DbNull },
      hidden: false,
    },
    select: {
      id: true,
      youtubeChannelId: true,
      channelName: true,
      description: true,
      keywords: true,
      channelIcp: true,
    },
    orderBy: { updatedAt: "desc" },
    take: limit,
  });
  console.log(`${creators.length} channel(s) without a stored domain`);
  if (creators.length === 0) return;

  let done = 0;
  let saved = 0;
  let skipped = 0;
  let failed = 0;
  let cursor = 0;

  async function worker() {
    while (cursor < creators.length) {
      const creator = creators[cursor++];
      try {
        const domain = await writeChannelDomain({
          id: creator.youtubeChannelId,
          title: creator.channelName,
          description: creator.description || "",
          keywords: creator.keywords,
          channelIcp: creator.channelIcp,
        });
        if (!domain) {
          skipped += 1;
        } else {
          await prisma.creator.update({
            where: { id: creator.id },
            data: { channelDomain: domain },
          });
          saved += 1;
        }
      } catch (error) {
        failed += 1;
        console.error(
          `failed ${creator.youtubeChannelId}: ${error instanceof Error ? error.message : "unknown"}`,
        );
      }
      done += 1;
      if (done % 25 === 0 || done === creators.length) {
        console.log(`progress ${done}/${creators.length} (saved ${saved}, skipped ${skipped}, failed ${failed})`);
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  console.log(`done: ${saved} saved, ${skipped} too thin to store, ${failed} failed`);
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "backfill failed");
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
