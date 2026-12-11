-- Deletes the creators outside the matcher's activity window (6 months).
--
-- Nothing happens unless you pass -v confirm=yes. Run
-- preview-delete-stale-channels.sql first and read its numbers.
--
--   docker compose exec -T postgres sh -c 'psql -v confirm=yes -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f -' \
--     < scripts/sql/delete-stale-channels.sql
--
-- What goes: `hidden = false`, a measured `lastActiveAt` older than six months,
-- and no link to a person. What stays: `lastActiveAt IS NULL` (never measured —
-- the nightly sweep can still prove such a channel alive), any creator an
-- advertiser has already been shown, and any creator already in a contact list.
--
-- Deletion is irreversible and takes the ICP profile, the domain verdict, the
-- embedding and the verified emails with it. If a deleted channel uploads again
-- it comes back with none of that: `storeHarvestedChannel` rebuilds it from
-- scratch, at full cost.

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

-- Fail instead of queueing behind a long lock: the site keeps serving reads.
SET lock_timeout = '30s';

BEGIN;

CREATE TEMP TABLE doomed ON COMMIT DROP AS
SELECT c.id
FROM "Creator" c
WHERE c.hidden = false
  AND c."lastActiveAt" IS NOT NULL
  AND c."lastActiveAt" < now() - interval '6 months'
  AND NOT EXISTS (SELECT 1 FROM "IcpChannelMatch" m WHERE m."creatorId" = c.id)
  AND NOT EXISTS (SELECT 1 FROM "ContactListMember" l WHERE l."creatorId" = c.id);

\echo '========== About to delete =========='
SELECT
  count(*) AS creators,
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM "EmailContact" e WHERE e."creatorId" = d.id)) AS with_email_rows
FROM doomed d;

\echo '========== Kept out of the delete, on purpose =========='
SELECT
  count(*) FILTER (
    WHERE "lastActiveAt" < now() - interval '6 months'
      AND EXISTS (SELECT 1 FROM "IcpChannelMatch" m WHERE m."creatorId" = c.id)
  ) AS kept_already_delivered,
  count(*) FILTER (
    WHERE "lastActiveAt" < now() - interval '6 months'
      AND EXISTS (SELECT 1 FROM "ContactListMember" l WHERE l."creatorId" = c.id)
  ) AS kept_in_a_contact_list,
  count(*) FILTER (WHERE "lastActiveAt" IS NULL) AS kept_never_read
FROM "Creator" c
WHERE c.hidden = false;

/* `JobItem.creatorId` is the one relation into Creator without ON DELETE
   CASCADE (it is optional, so Prisma leaves it to us). Cleared first so the
   delete below cannot fail on a foreign key halfway through. */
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

\echo 'Committed. Run preview-delete-stale-channels.sql again to confirm.'
