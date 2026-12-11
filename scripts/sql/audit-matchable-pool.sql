-- Why a "kept" channel can still be invisible to a match.
--
-- `MATCHABLE_FOR_ICP` (lib/creators/contact.ts) is the bar the dashboard counts:
-- visible, in band, ICP present, usable contact.
-- `catalogWhere` (lib/icp/vector-search.ts) is the bar the matcher reads, and it
-- adds two conditions the dashboard ignores:
--   * lastActiveAt >= now() - 6 months      (requireRecentActivity)
--   * embedding IS NOT NULL                   (vector path)
--     OR channelDomain IS NOT NULL            (domain fallback path)
-- A row can pass the first bar and fail the second. That gap is what this audit
-- measures, per gate, so a low "matchable" is never mistaken for a full pool.

\pset pager off

\echo '========== 1. The last 7 days of ingestion, gate by gate =========='

WITH base AS (
  SELECT
    k.id,
    k."discoverySource"::text AS src,
    (k."channelIcp" IS NOT NULL AND k."channelIcp"::text <> 'null') AS gate_icp,
    (k."subscriberVisibility" = 'PUBLIC'::"SubscriberVisibility"
      AND k."subscriberCount" >= 5000
      AND k."subscriberCount" <= 1000000) AS gate_band,
    (
      EXISTS (
        SELECT 1 FROM "EmailContact" e
        WHERE e."creatorId" = k.id
          AND COALESCE(e."emailAddress", '') <> ''
          AND NOT (e."verificationStatus" = 'INVALID'::"EmailVerificationStatus"
                   AND e."verificationProvider" = 'gmail-bounce')
      )
      OR COALESCE(k."instagramUrl", '') <> ''
      OR COALESCE(k."twitterUrl", '') <> ''
      OR COALESCE(k."tiktokUrl", '') <> ''
    ) AS gate_contact,
    (k."lastActiveAt" IS NOT NULL
      AND k."lastActiveAt" >= now() - interval '6 months') AS gate_active,
    (k.embedding IS NOT NULL) AS gate_vec,
    (k."channelDomain" IS NOT NULL) AS gate_domain,
    -- Nothing at all was written by fillMissingMatchCriteria: the criteria read
    -- threw (caught + logged as a warning) or found no signal. No sweep repairs it.
    (k."languageCheckedAt" IS NULL
      AND k."lastActiveAt" IS NULL
      AND k."averageViews" IS NULL
      AND k."recentPublicVideos" IS NULL) AS criteria_wrote_nothing
  FROM "Creator" k
  WHERE k.hidden = false
    AND k."discoveredAt" >= now() - interval '7 days'
)
SELECT
  count(*) AS rows,
  count(*) FILTER (WHERE gate_icp) AS icp,
  count(*) FILTER (WHERE gate_band) AS band,
  count(*) FILTER (WHERE gate_contact) AS contact,
  count(*) FILTER (WHERE gate_active) AS active_6m,
  count(*) FILTER (WHERE gate_vec) AS has_vector,
  count(*) FILTER (WHERE gate_domain) AS has_domain,
  count(*) FILTER (WHERE criteria_wrote_nothing) AS criteria_wrote_nothing,
  count(*) FILTER (
    WHERE gate_icp AND gate_band AND gate_contact AND gate_active
      AND (gate_vec OR gate_domain)
  ) AS reachable_by_matcher
FROM base;

\echo '========== 2. Of the rows the dashboard calls matchable, how many the matcher can actually return =========='

WITH c AS (
  SELECT
    k.id,
    (k."channelIcp" IS NOT NULL AND k."channelIcp"::text <> 'null') AS has_icp,
    (k."subscriberVisibility" = 'PUBLIC'::"SubscriberVisibility"
      AND k."subscriberCount" BETWEEN 5000 AND 1000000) AS in_band,
    (
      EXISTS (
        SELECT 1 FROM "EmailContact" e
        WHERE e."creatorId" = k.id
          AND e."verificationStatus"::text NOT IN ('INVALID', 'NOT_FOUND')
          AND COALESCE(e."isThirdParty", false) = false
          AND COALESCE(e."emailAddress", '') <> ''
      )
      OR COALESCE(k."instagramUrl", '') <> ''
      OR COALESCE(k."twitterUrl", '') <> ''
      OR COALESCE(k."tiktokUrl", '') <> ''
    ) AS has_contact,
    (k."lastActiveAt" IS NOT NULL
      AND k."lastActiveAt" >= now() - interval '6 months') AS active_6m,
    (k.embedding IS NOT NULL) AS has_vec,
    (k."channelDomain" IS NOT NULL) AS has_domain
  FROM "Creator" k
  WHERE k.hidden = false
), m AS (
  SELECT *, (has_icp AND in_band AND has_contact) AS matchable FROM c
)
SELECT
  count(*) FILTER (WHERE matchable) AS matchable,
  count(*) FILTER (WHERE matchable AND active_6m AND (has_vec OR has_domain)) AS reachable,
  count(*) FILTER (WHERE matchable AND NOT active_6m) AS dropped_no_recent_activity,
  count(*) FILTER (WHERE matchable AND active_6m AND NOT has_vec AND NOT has_domain) AS dropped_no_vector_no_domain,
  count(*) FILTER (WHERE matchable AND active_6m AND has_vec AND has_domain) AS both_routes,
  count(*) FILTER (WHERE matchable AND active_6m AND NOT has_vec AND has_domain) AS domain_route_only
FROM m;

\echo '========== 3. Which embedding model the catalog actually holds =========='

SELECT
  COALESCE("embeddingModel", '(none)') AS model,
  count(*) AS rows,
  count(*) FILTER (WHERE embedding IS NOT NULL) AS with_vector
FROM "Creator"
WHERE hidden = false
GROUP BY 1
ORDER BY 2 DESC;

\echo '========== 4. Where the two sources stand, reachable vs stranded =========='

WITH base AS (
  SELECT
    k.id,
    k."discoverySource"::text AS src,
    (k."channelIcp" IS NOT NULL AND k."channelIcp"::text <> 'null') AS gate_icp,
    (k."subscriberVisibility" = 'PUBLIC'::"SubscriberVisibility"
      AND k."subscriberCount" BETWEEN 5000 AND 1000000) AS gate_band,
    (
      EXISTS (
        SELECT 1 FROM "EmailContact" e
        WHERE e."creatorId" = k.id
          AND COALESCE(e."emailAddress", '') <> ''
          AND NOT (e."verificationStatus" = 'INVALID'::"EmailVerificationStatus"
                   AND e."verificationProvider" = 'gmail-bounce')
      )
      OR COALESCE(k."instagramUrl", '') <> ''
      OR COALESCE(k."twitterUrl", '') <> ''
      OR COALESCE(k."tiktokUrl", '') <> ''
    ) AS gate_contact,
    (k."lastActiveAt" >= now() - interval '6 months') AS gate_active,
    (k.embedding IS NOT NULL) AS gate_vec,
    (k."channelDomain" IS NOT NULL) AS gate_domain
  FROM "Creator" k
  WHERE k.hidden = false
)
SELECT
  src AS source,
  count(*) AS rows,
  count(*) FILTER (WHERE gate_icp AND gate_band AND gate_contact) AS matchable,
  count(*) FILTER (
    WHERE gate_icp AND gate_band AND gate_contact AND gate_active
      AND (gate_vec OR gate_domain)
  ) AS reachable,
  count(*) FILTER (WHERE gate_icp AND gate_band AND gate_contact AND NOT gate_active) AS no_recent_activity
FROM base
GROUP BY 1
ORDER BY 2 DESC;
