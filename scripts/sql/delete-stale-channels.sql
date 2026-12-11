-- Deletes the creators outside the matcher's activity window (6 months).
--
-- Nothing happens unless you pass -v confirm=yes. Run
-- preview-delete-stale-channels.sql first and read its numbers.
--
--   docker compose exec -T postgres sh -c 'psql -v confirm=yes -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f -' \
--     < scripts/sql/delete-stale-channels.sql
--
-- Why batches instead of one big DELETE: the ingest and the nightly sweep write
-- `Creator` rows while this runs, and one statement touching 13,000 rows takes
-- their locks and waits for them. A batch that cannot get its locks gives up
-- after a few seconds and the run moves on; the next batch retries the same
-- predicate. Everything is resumable and idempotent — the predicate is the truth,
-- so re-running after an interruption simply continues.
--
-- No `JobItem` cleanup step: that foreign key is already
-- `ON DELETE SET NULL` (migration 20261013142050_init), so the database detaches
-- the job items itself. An explicit UPDATE there only added lock contention.
--
-- What goes: `hidden = false`, a measured `lastActiveAt` older than six months,
-- no `IcpChannelMatch` (a proposal already delivered) and no `ContactListMember`
-- (a person's saved list, which cascades). What stays: `lastActiveAt IS NULL`,
-- which is never measured rather than measured dead — the nightly sweep can still
-- prove such a channel alive.

\set ON_ERROR_STOP off

\if :{?confirm}
\else
  \echo 'Refused: nothing deleted. Re-run with -v confirm=yes'
  \quit
\endif
\if :confirm
\else
  \echo 'Refused: nothing deleted. Re-run with -v confirm=yes'
  \quit
\endif

\pset pager off

/* Session-level, so every generated statement inherits them. A batch that meets
   a lock held by the ingest steps aside instead of blocking it. */
SET lock_timeout = '8s';
SET statement_timeout = '120s';

\echo '========== Before =========='
SELECT
  count(*) FILTER (WHERE "lastActiveAt" < now() - interval '6 months') AS stale,
  count(*) AS visible_total
FROM "Creator" c
WHERE c.hidden = false;

\echo '========== Deleting, 400 at a time =========='
/* 40 statements x 400 = 16,000, above the 13,433 counted. A shorter remainder
   just deletes zero rows and costs nothing. `\gexec` runs each generated DELETE
   as its own statement, so each commits on its own: an interruption keeps what
   is already done. */
SELECT format(
  $del$DELETE FROM "Creator" WHERE id IN (
    SELECT c2.id FROM "Creator" c2
    WHERE c2.hidden = false
      AND c2."lastActiveAt" IS NOT NULL
      AND c2."lastActiveAt" < now() - interval '6 months'
      AND NOT EXISTS (SELECT 1 FROM "IcpChannelMatch" m WHERE m."creatorId" = c2.id)
      AND NOT EXISTS (SELECT 1 FROM "ContactListMember" l WHERE l."creatorId" = c2.id)
    LIMIT 400
  )$del$
)
FROM generate_series(1, 40)
\gexec

-- Every NOT EXISTS above rides an index (`IcpChannelMatch_creatorId_idx`,
-- `ContactListMember_creatorId_idx`), so each batch reads 400 rows and stops
-- instead of scanning either table.
RESET lock_timeout;
RESET statement_timeout;

\echo '========== After =========='
SELECT
  count(*) FILTER (WHERE "lastActiveAt" < now() - interval '6 months') AS stale_left,
  count(*) FILTER (WHERE "lastActiveAt" IS NULL) AS never_read,
  count(*) AS visible_total
FROM "Creator" c
WHERE c.hidden = false;

\echo '========== What was deliberately kept =========='
SELECT
  count(*) FILTER (
    WHERE "lastActiveAt" < now() - interval '6 months'
      AND EXISTS (SELECT 1 FROM "IcpChannelMatch" m WHERE m."creatorId" = c.id)
  ) AS kept_already_delivered,
  count(*) FILTER (
    WHERE "lastActiveAt" < now() - interval '6 months'
      AND EXISTS (SELECT 1 FROM "ContactListMember" l WHERE l."creatorId" = c.id)
  ) AS kept_in_a_contact_list
FROM "Creator" c
WHERE c.hidden = false;

\echo ''
\echo 'A non-zero `stale_left` means some batches hit a lock: just run this again.'
