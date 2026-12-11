-- Round 2 of the same audit: the 13 493 matchable-but-unreachable rows.
--
-- Section 1 of round 1 showed every other gate is clean (ICP, band, contact,
-- vector, domain all ~100%) and that the whole gap sits on `lastActiveAt`.
-- This pass splits that gap in two, because the two halves have nothing in
-- common:
--
--   a) `lastActiveAt IS NULL`  — the activity read returned no video at all.
--      `selectRecentPublicVideos` (lib/youtube/metrics.ts) keeps the 10 newest
--      videos without filtering by date, so a live but old channel still gets a
--      date. A null therefore means the uploads listing came back empty.
--   b) `lastActiveAt < 6 months` — a real date, correctly outside the window
--      (`ACTIVE_WINDOW_MONTHS`). The channel is stale, the exclusion is right.
--
-- Read-only. Paste the whole output back.

\pset pager off

\echo '========== 5. The gap, split: never read vs read and stale =========='

WITH BASE AS (
  SELECT
    k.id,
    k."lastActiveAt",
    k."averageViews",
    k."recentPublicVideos",
    k."languageCheckedAt",
    k."videoCount",
    (k."channelIcp" IS NOT NULL AND k."channelIcp"::text <> 'null') AS has_icp,
    (k."subscriberVisibility" = 'PUBLIC'::"SubscriberVisibility"
      AND k."subscriberCount" BETWEEN 5000 AND 1000000) AS in_band,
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
    ) AS has_contact
  FROM "Creator" k
  WHERE k.hidden = false
), m AS (
  SELECT * FROM BASE WHERE has_icp AND in_band AND has_contact
)
SELECT
  CASE
    WHEN "lastActiveAt" IS NULL THEN 'a_null_never_read'
    WHEN "lastActiveAt" < now() - interval '6 months' THEN 'b_stale_older_than_6m'
    ELSE 'c_reachable'
  END AS state,
  count(*) AS rows,
  count(*) FILTER (WHERE "recentPublicVideos" IS NULL) AS no_video_sample,
  count(*) FILTER (WHERE "averageViews" IS NULL) AS no_avg_views,
  count(*) FILTER (WHERE "languageCheckedAt" IS NOT NULL) AS lang_checked,
  count(*) FILTER (WHERE "videoCount" >= 10) AS video_count_ge_10
FROM m
GROUP BY 1
ORDER BY 1;

\echo '========== 6. Age of lastActiveAt across the matchable pool =========='

WITH BASE AS (
  SELECT
    k."lastActiveAt",
    (k."channelIcp" IS NOT NULL AND k."channelIcp"::text <> 'null') AS has_icp,
    (k."subscriberVisibility" = 'PUBLIC'::"SubscriberVisibility"
      AND k."subscriberCount" BETWEEN 5000 AND 1000000) AS in_band,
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
    ) AS has_contact
  FROM "Creator" k
  WHERE k.hidden = false
)
SELECT
  CASE
    WHEN "lastActiveAt" IS NULL THEN 'never read'
    WHEN "lastActiveAt" >= now() - interval '1 month' THEN '0-1 month'
    WHEN "lastActiveAt" >= now() - interval '3 months' THEN '1-3 months'
    WHEN "lastActiveAt" >= now() - interval '6 months' THEN '3-6 months'
    WHEN "lastActiveAt" >= now() - interval '12 months' THEN '6-12 months'
    WHEN "lastActiveAt" >= now() - interval '24 months' THEN '12-24 months'
    ELSE 'over 24 months'
  END AS age,
  count(*) AS rows
FROM BASE
WHERE has_icp AND in_band AND has_contact
GROUP BY 1
ORDER BY 2 DESC;

\echo '========== 7. The repair sweep: does it run, how far does it get =========='

SELECT
  id,
  "createdAt",
  "completedAt",
  status,
  "processedRecords" AS walked,
  "successCount" AS removed,
  "failureCount" AS skipped,
  left(COALESCE("errorSummary", ''), 140) AS note
FROM "ProcessingJob"
WHERE type = 'PRUNE_INACTIVE_CHANNELS'
ORDER BY "createdAt" DESC
LIMIT 10;

\echo '========== 8. What the sweep must walk every single night =========='

SELECT
  count(*) FILTER (WHERE "lastActiveAt" IS NULL) AS due_never_read,
  count(*) FILTER (
    WHERE "lastActiveAt" IS NOT NULL
      AND "lastActiveAt" < now() - interval '6 months' - interval '14 days'
  ) AS due_stale_forever,
  count(*) AS due_total
FROM "Creator"
WHERE hidden = false;
