-- Deletes the creators outside the matcher's activity window (6 months).
--
-- Nothing happens unless you pass -v confirm=yes. Run
-- preview-delete-stale-channels.sql first and read its numbers.
--
--   docker compose exec -T postgres sh -c 'psql -v confirm=yes -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f -' \
--     < scripts/sql/delete-stale-channels.sql
--
-- What goes: `hidden = false`, a measured `lastActiveAt` older than six months,
-- and no `IcpChannelMatch`. What stays: `lastActiveAt IS NULL` (never measured —
-- the nightly sweep can still prove such a channel alive), and any creator an
-- advertiser has already been shown.
--
-- Deletion is irreversible and takes the ICP profile, the domain verdict and the
-- embedding with it. If a deleted channel uploads again it comes back with none
-- of that: `storeHarvestedChannel` rebuilds it from scratch, at full cost.

\set ON_ERROR_STOP on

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

BEGIN;

CREATE TEMP TABLE doomed ON COMMIT DROP AS
SELECT c.id
FROM "Creator" c
WHERE c.hidden = false
  AND c."lastActiveAt" IS NOT NULL
  AND c."lastActiveAt" < now() - interval '6 months'
  AND NOT EXISTS (SELECT 1 FROM "IcpChannelMatch" m WHERE m."creatorId" = c.id);

\echo '========== About to delete =========='
SELECT count(*) AS creators FROM doomed;

/* `JobItem.creatorId` is the one relation without ON DELETE CASCADE (it is
   optional, so Prisma leaves it to us). Cleared first so the delete below cannot
   fail on a foreign key halfway through. */
UPDATE "JobItem" j
SET "creatorId" = NULL
FROM doomed d
WHERE j."creatorId" = d.id;

DELETE FROM "Creator" c
USING doomed d
WHERE c.id = d.id;

\echo '========== What is left out of the window =========='
SELECT
  count(*) FILTER (WHERE "lastActiveAt" < now() - interval '6 months') AS stale_still_there,
  count(*) FILTER (WHERE "lastActiveAt" IS NULL) AS never_read_still_there,
  count(*) AS visible_total
FROM "Creator" c
WHERE c.hidden = false;

COMMIT;

\echo 'The delete is committed. Run preview-delete-stale-channels.sql again to confirm.'
