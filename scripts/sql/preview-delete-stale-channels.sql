-- What "delete the channels inactive for more than 6 months" would touch.
--
-- Read-only. Run this first, check the numbers, then run
-- delete-stale-channels.sql (which refuses to do anything without -v confirm=yes).
--
--   docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f -' \
--     < scripts/sql/preview-delete-stale-channels.sql
--
-- The bar is the one the matcher applies: `catalogWhere` -> `requireRecentActivity`
-- -> `activeSince()`, six months. A row below it is stored, profiled and
-- embedded, and no search ever returns it.
--
-- Three things are deliberately NOT in scope:
--   * `lastActiveAt IS NULL` — never measured, not measured-as-dead. The nightly
--     sweep can still write a real date if the channel is alive, so deleting on
--     an unknown would throw away live channels whose read failed.
--   * a row linked to an `IcpChannelMatch` — that link is a proposal an
--     advertiser has already received.
--   * a row sitting in a `ContactList` — that membership is a person's curation,
--     and the foreign key cascades, so deleting the creator would quietly shrink
--     their list.
--
-- Both exclusions are reported below, so the cost of keeping them is visible.

\pset pager off

\echo '========== 1. What is out of the activity window =========='
SELECT
  count(*) FILTER (WHERE "lastActiveAt" IS NULL) AS never_read_left_alone,
  count(*) FILTER (WHERE "lastActiveAt" < now() - interval '6 months') AS stale_confirmed,
  count(*) FILTER (
    WHERE "lastActiveAt" < now() - interval '6 months'
      AND EXISTS (SELECT 1 FROM "IcpChannelMatch" m WHERE m."creatorId" = c.id)
  ) AS stale_already_delivered,
  count(*) FILTER (
    WHERE "lastActiveAt" < now() - interval '6 months'
      AND EXISTS (SELECT 1 FROM "ContactListMember" l WHERE l."creatorId" = c.id)
  ) AS stale_in_a_contact_list,
  count(*) FILTER (
    WHERE "lastActiveAt" < now() - interval '6 months'
      AND NOT EXISTS (SELECT 1 FROM "IcpChannelMatch" m WHERE m."creatorId" = c.id)
      AND NOT EXISTS (SELECT 1 FROM "ContactListMember" l WHERE l."creatorId" = c.id)
  ) AS would_be_deleted,
  count(*) AS visible_total
FROM "Creator" c
WHERE c.hidden = false;

\echo '========== 2. Age of the rows that would go =========='
SELECT
  CASE
    WHEN "lastActiveAt" >= now() - interval '12 months' THEN '6-12 months'
    WHEN "lastActiveAt" >= now() - interval '24 months' THEN '12-24 months'
    ELSE 'over 24 months'
  END AS age,
  count(*) AS rows,
  count(*) FILTER (WHERE "channelIcp" IS NOT NULL) AS with_icp,
  count(*) FILTER (WHERE EXISTS (
    SELECT 1 FROM "EmailContact" e
    WHERE e."creatorId" = c.id
      AND e."verificationStatus" NOT IN ('INVALID', 'NOT_FOUND')
      AND e."isThirdParty" = false
  )) AS with_usable_email
FROM "Creator" c
WHERE c.hidden = false
  AND c."lastActiveAt" < now() - interval '6 months'
  AND NOT EXISTS (SELECT 1 FROM "IcpChannelMatch" m WHERE m."creatorId" = c.id)
  AND NOT EXISTS (SELECT 1 FROM "ContactListMember" l WHERE l."creatorId" = c.id)
GROUP BY 1
ORDER BY min("lastActiveAt") DESC;

\echo '========== 3. What the catalog is left with =========='
-- `inside_the_window_after` is the ceiling for matching: `catalogWhere` adds
-- embedding, domain and contact on top, so the real pool is slightly smaller.
SELECT
  count(*) FILTER (
    WHERE "lastActiveAt" >= now() - interval '6 months'
  ) AS inside_the_window_after,
  count(*) FILTER (
    WHERE "lastActiveAt" IS NULL
  ) AS never_read_still_there
FROM "Creator" c
WHERE c.hidden = false;

\echo '========== 4. A sample of the rows that would go =========='
SELECT
  c."channelName",
  c."subscriberCount",
  c."lastActiveAt"::date AS last_upload,
  c."country"
FROM "Creator" c
WHERE c.hidden = false
  AND c."lastActiveAt" < now() - interval '6 months'
  AND NOT EXISTS (SELECT 1 FROM "IcpChannelMatch" m WHERE m."creatorId" = c.id)
  AND NOT EXISTS (SELECT 1 FROM "ContactListMember" l WHERE l."creatorId" = c.id)
ORDER BY c."lastActiveAt" DESC
LIMIT 10;
