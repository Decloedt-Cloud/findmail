/**
 * Which channel the ICP backfill writes a profile for next.
 *
 * `writeChannelIcpDetailed` reports `generated: false` when DeepSeek did not
 * answer — a missing key, an outage, an unreadable reply. The profile it returns
 * then is `fallbackChannelIcp`, assembled from the channel's own keywords: a
 * placeholder, not an audience anybody described. Storing it is what would make a
 * channel proposable on invented evidence (`USABLE_CONTACT` + `channelIcp`), so
 * neither the backfill nor the match enrichment stores it.
 *
 * A row that could not be described is therefore parked, exactly like the daily
 * language backfill parks a channel it could not settle
 * (`Creator.backfillHeldAt`, `lib/icp/backfill-priority.ts`): read last, and not
 * retried inside the window, so an outage does not spend every run's budget on
 * the same rows and starve the channels a description can actually be written
 * for.
 *
 * `channelIcpHeldAt` is its own column rather than `backfillHeldAt`: the two
 * backfills settle different facts, and sharing one field would let an ICP
 * outage silently postpone the language reads.
 *
 * `channelIcpWaitingWhere` is pure — no prisma client, no clock of its own. The
 * caller passes the values in. `holdChannelIcp` is the one write here, shared by
 * the two paths that refuse to store a fallback profile.
 */

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";

/** Days a channel waits before the ICP backfill tries its profile again. */
export const CHANNEL_ICP_RETRY_DAYS = (() => {
  const parsed = Number(process.env.CHANNEL_ICP_RETRY_DAYS);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 7;
})();

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Channels the backfill may pick now: never held, or held longer ago than the
 * retry window. A held channel inside the window is excluded from the read and
 * from the "remaining" count, so the sweep can finish instead of chasing rows
 * nothing can describe.
 */
export function channelIcpWaitingWhere(
  now: Date = new Date(),
  retryDays: number = CHANNEL_ICP_RETRY_DAYS,
): Prisma.CreatorWhereInput {
  const since = new Date(now.getTime() - Math.max(0, retryDays) * DAY_MS);
  return { OR: [{ channelIcpHeldAt: null }, { channelIcpHeldAt: { lt: since } }] };
}

/**
 * Parks a row whose profile nobody wrote.
 *
 * Both catalog writers call this instead of storing `fallbackChannelIcp`: the
 * background backfill and the enrichment that follows a match. The row keeps its
 * place in the queue, at the back, and is retried after the window — so an
 * outage costs delay, never a fabricated audience.
 */
export async function holdChannelIcp(creatorId: string): Promise<void> {
  await prisma.creator.update({
    where: { id: creatorId },
    data: { channelIcpHeldAt: new Date() },
  }).catch((error) => {
    logger.warn("channel icp hold skipped", {
      creatorId,
      message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
    });
  });
}
