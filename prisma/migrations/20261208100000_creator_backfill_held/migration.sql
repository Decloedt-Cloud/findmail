-- The daily language backfill had no way to tell a channel it had already read
-- and found inconclusive from one it had never read: both were
-- languageCheckedAt NULL, languageReadVersion 0. The pending query therefore
-- returned the same lowest ids first on every lot, so a handful of unsettleable
-- channels consumed the front of the queue (and the quota) every day.
--
-- `backfillHeldAt` records that attempt. The backfill orders channels with it
-- set last, and skips them for a retry window, so an unfinished channel no
-- longer starves the ones nobody has read yet.
ALTER TABLE "Creator" ADD COLUMN IF NOT EXISTS "backfillHeldAt" TIMESTAMP(3);
