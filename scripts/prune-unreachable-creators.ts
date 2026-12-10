import "../lib/load-env";
import { prisma } from "../lib/db";
import { pruneReason } from "../lib/creators/prune";

const BATCH = 100;
const apply = process.argv.includes("--apply");

async function main() {
  let cursor: string | null = null;
  let scanned = 0;
  let marked = 0;
  let expired = 0;
  let deleted = 0;

  for (;;) {
    const rows: Array<{
      id: string;
      channelName: string;
      youtubeChannelId: string;
      instagramUrl: string | null;
      twitterUrl: string | null;
      tiktokUrl: string | null;
      officialWebsiteUrl: string | null;
      emailSearchStatus: string;
      discoveredAt: Date;
      emails: { id: string }[];
    }> = await prisma.creator.findMany({
      where: cursor ? { id: { gt: cursor } } : undefined,
      orderBy: { id: "asc" },
      take: BATCH,
      select: {
        id: true,
        channelName: true,
        youtubeChannelId: true,
        instagramUrl: true,
        twitterUrl: true,
        tiktokUrl: true,
        officialWebsiteUrl: true,
        emailSearchStatus: true,
        discoveredAt: true,
        emails: {
          where: {
            verificationStatus: { notIn: ["INVALID", "NOT_FOUND"] },
            /* Same bar as `USABLE_CONTACT`: somebody else's inbox is not a way
               to reach the channel, so it cannot defend the row. */
            isThirdParty: false,
            emailAddress: { not: "" },
          },
          select: { id: true },
          take: 1,
        },
      },
    });
    if (rows.length === 0) break;

    for (const creator of rows) {
      scanned += 1;
      cursor = creator.id;
      const reason = pruneReason({
        officialWebsiteUrl: creator.officialWebsiteUrl,
        instagramUrl: creator.instagramUrl,
        twitterUrl: creator.twitterUrl,
        tiktokUrl: creator.tiktokUrl,
        emailCount: creator.emails.length,
        emailSearchStatus: creator.emailSearchStatus,
        discoveredAt: creator.discoveredAt,
      });
      /* The worker keeps any row with a way to reach the channel; this script only
         removes what the keep rule cannot defend any more — nothing at all, or a
         site the crawl read and found empty, past the grace window. */
      if (!reason) continue;
      marked += 1;
      if (reason === "site-crawl-exhausted") expired += 1;
      console.log(
        `${apply ? "delete" : "would-delete"} ${creator.youtubeChannelId} · ${creator.channelName} · ${reason}`,
      );
      if (!apply) continue;
      await prisma.jobItem.updateMany({ where: { creatorId: creator.id }, data: { creatorId: null } });
      await prisma.creator.delete({ where: { id: creator.id } });
      deleted += 1;
    }
  }

  console.log(
    apply
      ? `Done. scanned=${scanned} deleted=${deleted} (${expired} site-backed, crawl exhausted)`
      : `Dry run. scanned=${scanned} would-delete=${marked} (${expired} site-backed, crawl exhausted). Re-run with --apply to delete.`,
  );
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Prune failed.");
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
