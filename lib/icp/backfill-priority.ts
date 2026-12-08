/**
 * Which channel the daily language backfill reads next.
 *
 * The backfill had no memory of a failed read: a channel that came back
 * inconclusive stayed `languageCheckedAt = null` and `languageReadVersion = 0`,
 * the exact state of a channel nobody had touched. Ordering by those two fields
 * therefore returned the same lowest ids on every lot — a handful of channels
 * that cannot be settled (no comments, no public videos, a private channel)
 * took the front of the queue and the day's budget, and fresh channels were
 * never reached.
 *
 * `Creator.backfillHeldAt` records the attempt. A channel that came back
 * inconclusive is read **last**, and is skipped for a retry window so the daily
 * loop can finish instead of re-reading the same channels forever.
 *
 * Pure: no prisma client, no clock of its own. The script passes the values in.
 */

import type { Prisma } from "@prisma/client";

/** Days a channel waits before the backfill reads it again after a hold. */
export const BACKFILL_HELD_RETRY_DAYS = (() => {
  const parsed = Number(process.env.BACKFILL_HELD_RETRY_DAYS);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 7;
})();

const DAY_MS = 24 * 60 * 60 * 1000;

/** What a finished read left behind, for deciding whether the channel is held. */
export type HeldSignals = {
  /** The language was due on this read (`languageCheckedAt` null or an older rule). */
  languageDue: boolean;
  /** The read settled the language (`spoken.conclusive`). */
  languageSettled: boolean;
  averageViews: number | null;
  lastActiveAt: string | null;
  /** How many recent public videos the read returned. */
  recentVideos: number;
};

/**
 * True when the channel still misses something it was due, i.e. the read was
 * inconclusive for language, views, or videos. Such a channel is parked at the
 * back of the queue; a channel whose read settled everything clears the marker.
 */
export function backfillStillHeld(signals: HeldSignals): boolean {
  const languageMissing = signals.languageDue && !signals.languageSettled;
  const viewsMissing = signals.averageViews == null || signals.lastActiveAt == null;
  const videosMissing = !signals.languageDue && signals.recentVideos === 0;
  return languageMissing || viewsMissing || videosMissing;
}

/**
 * Channels the backfill may pick now: never held, or held longer ago than the
 * retry window. A held channel inside the window is parked — excluded from both
 * the read and the "remaining" count, so the shell loop can terminate.
 */
export function heldWaitingWhere(
  now: Date = new Date(),
  retryDays: number = BACKFILL_HELD_RETRY_DAYS,
): Prisma.CreatorWhereInput {
  const since = new Date(now.getTime() - Math.max(0, retryDays) * DAY_MS);
  return { OR: [{ backfillHeldAt: null }, { backfillHeldAt: { lt: since } }] };
}

/**
 * Only the channels whose retry window has expired. Used to fill a lot after
 * every channel never held has been taken, so a held channel in the language
 * pass cannot take the slot of a fresh one in the views pass.
 */
export function parkedRetryWhere(
  now: Date = new Date(),
  retryDays: number = BACKFILL_HELD_RETRY_DAYS,
): Prisma.CreatorWhereInput {
  const since = new Date(now.getTime() - Math.max(0, retryDays) * DAY_MS);
  return { backfillHeldAt: { not: null, lt: since } };
}

/**
 * Sort key that puts a held channel behind every channel never held. PostgreSQL
 * sorts NULLs last on `ASC`, so `nulls: "first"` is required — without it the
 * held channels would come first, which is the bug this fixes.
 */
export const heldLastOrder: Prisma.CreatorOrderByWithRelationInput = {
  backfillHeldAt: { sort: "asc", nulls: "first" },
};
