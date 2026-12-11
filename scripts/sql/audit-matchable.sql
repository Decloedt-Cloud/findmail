-- Why the Hugging Face ingest "keeps" channels the catalogue cannot match.
--
-- Read-only. Run against production Postgres:
--   docker compose exec -T postgres psql -U findmail -d findmail -f - < scripts/sql/audit-matchable.sql
--
-- Each block prints its own heading; paste the whole output back.
-- `\x auto` switches to one field per line when a row is wider than the screen,
-- which is what the first block needs.

\pset pager off
\x auto

\echo '========== 1. Matchable vs not, split by the check that failed =========='
-- Reproduces MATCHABLE_FOR_ICP (lib/creators/contact.ts) and then splits the
-- "not matchable" count with the same checks as unmatchableReasons
-- (lib/creators/matchable.ts). A channel can fail several checks at once, so
-- r_* do not sum to not_matchable.
WITH c AS (
  SELECT
    k.id,
    k."subscriberVisibility"::text AS vis,
    k."subscriberCount" AS subs,
    (k."channelIcp" IS NOT NULL AND k."channelIcp"::text <> 'null') AS has_icp,
    (k."channelIcpHeldAt" IS NOT NULL) AS icp_parked,
    (COALESCE(k."officialWebsiteUrl", '') <> '') AS has_site,
    (COALESCE(k."instagramUrl", '') <> ''
      OR COALESCE(k."twitterUrl", '') <> ''
      OR COALESCE(k."tiktokUrl", '') <> '') AS has_social,
    EXISTS (
      SELECT 1 FROM "EmailContact" e
      WHERE e."creatorId" = k.id
        AND e."verificationStatus"::text NOT IN ('INVALID', 'NOT_FOUND')
        AND COALESCE(e."isThirdParty", false) = false
        AND COALESCE(e."emailAddress", '') <> ''
    ) AS has_usable_email,
    EXISTS (
      SELECT 1 FROM "EmailContact" e WHERE e."creatorId" = k.id
    ) AS has_any_email
  FROM "Creator" k
  WHERE k."hidden" = false
), f AS (
  SELECT
    *,
    (has_usable_email OR has_social) AS has_contact,
    (vis = 'PUBLIC' AND subs IS NOT NULL AND subs BETWEEN 5000 AND 1000000) AS in_band
  FROM c
)
SELECT
  count(*) AS visible,
  count(*) FILTER (WHERE has_icp AND has_contact AND in_band) AS matchable,
  count(*) FILTER (WHERE NOT (has_icp AND has_contact AND in_band)) AS not_matchable,
  count(*) FILTER (WHERE NOT has_icp) AS r_no_icp,
  count(*) FILTER (WHERE NOT has_contact) AS r_no_contact,
  count(*) FILTER (WHERE vis <> 'PUBLIC' OR subs IS NULL) AS r_subs_unknown,
  count(*) FILTER (WHERE vis = 'PUBLIC' AND subs < 5000) AS r_subs_too_few,
  count(*) FILTER (WHERE vis = 'PUBLIC' AND subs > 1000000) AS r_subs_too_many,
  count(*) FILTER (WHERE icp_parked) AS icp_parked,
  count(*) FILTER (WHERE has_site AND NOT has_contact) AS site_only,
  count(*) FILTER (
    WHERE has_any_email AND NOT has_usable_email AND NOT has_social
  ) AS email_dead_or_third_party
FROM f;

\echo '========== 2. The parked-ICP backlog (DeepSeek did not answer) =========='
-- storeHarvestedChannel parks a row (channelIcpHeldAt) instead of storing the
-- keyword fallback, and never deletes it. A row parked past the retry window
-- means the ICP backfill is behind, not that the ingest stored junk.
SELECT
  count(*) FILTER (
    WHERE "channelIcp" IS NULL AND "channelIcpHeldAt" IS NOT NULL
  ) AS parked_waiting_retry,
  count(*) FILTER (
    WHERE "channelIcp" IS NULL AND "channelIcpHeldAt" IS NULL
  ) AS never_described_no_hold,
  count(*) FILTER (
    WHERE "channelIcpHeldAt" IS NOT NULL
      AND "channelIcpHeldAt" < now() - interval '7 days'
  ) AS parked_past_retry_window,
  min("channelIcpHeldAt") AS oldest_hold,
  max("channelIcpHeldAt") AS newest_hold
FROM "Creator"
WHERE "hidden" = false;

\echo '========== 3. When the gap is created: by week =========='
SELECT
  date_trunc('week', "discoveredAt")::date AS week,
  count(*) AS rows,
  count(*) FILTER (WHERE "channelIcp" IS NULL) AS no_icp,
  count(*) FILTER (
    WHERE "subscriberVisibility"::text <> 'PUBLIC' OR "subscriberCount" IS NULL
  ) AS subs_unknown,
  count(*) FILTER (WHERE "emailSearchStatus"::text = 'NOT_FOUND') AS site_crawl_found_nothing
FROM "Creator"
WHERE "hidden" = false
  AND "discoveredAt" >= now() - interval '8 weeks'
GROUP BY 1
ORDER BY 1 DESC;

\echo '========== 4. What the ingest runs actually reported =========='
SELECT
  id,
  "createdAt",
  status,
  "successCount" AS kept,
  "processedRecords" AS browsed,
  "noEmailCount" AS no_contact,
  "duplicatesPrevented" AS dupes,
  "failureCount" AS errors,
  left(COALESCE("errorSummary", ''), 160) AS note
FROM "ProcessingJob"
WHERE type = 'INGEST_HF_CHANNELS'
ORDER BY "createdAt" DESC
LIMIT 15;

\echo '========== 5. Can HF rows be told apart at all? =========='
-- Expected answer: no. storeHarvestedChannel writes source YOUTUBE_SEARCH and
-- saveDiscoveredChannel persists only `keywords`, so the provenance is lost.
SELECT
  "discoverySource"::text AS source,
  count(*) AS rows,
  count(*) FILTER (WHERE "channelIcp" IS NULL) AS no_icp
FROM "Creator"
WHERE "hidden" = false
GROUP BY 1
ORDER BY 2 DESC;
