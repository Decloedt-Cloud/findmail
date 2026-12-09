-- Where a match run spends its time.
--
-- `ProcessingJob.createdAt` is the enqueue, `startedAt` is the moment a worker
-- picked the run up, `completedAt` is the end. The gap between the first two is
-- queue wait — invisible in the duration the advertiser sees, and the first thing
-- to rule out before optimizing any step inside the run.
--
-- Run with:  docker compose exec -T db psql -U <user> -d <db> -f /path/match-timing.sql
-- or paste a block into psql. Nothing here writes.

-- 1. Queue wait vs real work, all completed match runs.
WITH runs AS (
  SELECT
    EXTRACT(EPOCH FROM ("startedAt" - "createdAt")) * 1000 AS queue_ms,
    EXTRACT(EPOCH FROM ("completedAt" - "startedAt")) * 1000 AS work_ms
  FROM "ProcessingJob"
  WHERE type = 'MATCH_ICP_CHANNELS'
    AND "startedAt" IS NOT NULL
    AND "completedAt" IS NOT NULL
    AND "createdAt" > now() - interval '14 days'
)
SELECT
  count(*) AS runs,
  round(percentile_cont(0.5) WITHIN GROUP (ORDER BY queue_ms)) AS queue_p50_ms,
  round(percentile_cont(0.9) WITHIN GROUP (ORDER BY queue_ms)) AS queue_p90_ms,
  round(percentile_cont(0.5) WITHIN GROUP (ORDER BY work_ms))  AS work_p50_ms,
  round(percentile_cont(0.9) WITHIN GROUP (ORDER BY work_ms))  AS work_p90_ms
FROM runs;

-- 2. Work time by outcome. A zero-match run that is slower than a successful one
--    means the run kept searching and reading for nothing.
WITH runs AS (
  SELECT
    j.status, j."completedAt", j."startedAt", j."createdAt",
    EXTRACT(EPOCH FROM (j."completedAt" - j."startedAt")) * 1000 AS work_ms,
    b.status AS outcome,
    b."matchedChannelCount" AS matched
  FROM "ProcessingJob" j
  JOIN "BrandIcp" b ON b."processingJobId" = j.id
  WHERE j.type = 'MATCH_ICP_CHANNELS'
    AND j."startedAt" IS NOT NULL
    AND j."completedAt" IS NOT NULL
    AND j."createdAt" > now() - interval '14 days'
)
SELECT
  outcome,
  count(*) AS runs,
  round(percentile_cont(0.5) WITHIN GROUP (ORDER BY work_ms)) AS work_p50_ms,
  round(percentile_cont(0.9) WITHIN GROUP (ORDER BY work_ms)) AS work_p90_ms,
  round(avg(matched), 1) AS avg_matched,
  count(*) FILTER (WHERE matched = 0) AS zero_runs
FROM runs
GROUP BY outcome
ORDER BY runs DESC;

-- 3. How far past the run budget the overrun goes (default 3 min, ICP_MATCH_BUDGET_MS).
WITH runs AS (
  SELECT EXTRACT(EPOCH FROM ("completedAt" - "startedAt")) * 1000 AS work_ms
  FROM "ProcessingJob"
  WHERE type = 'MATCH_ICP_CHANNELS'
    AND "startedAt" IS NOT NULL
    AND "completedAt" IS NOT NULL
    AND "createdAt" > now() - interval '14 days'
)
SELECT
  count(*) AS runs,
  count(*) FILTER (WHERE work_ms > 180000) AS over_budget,
  round(percentile_cont(0.5) WITHIN GROUP (ORDER BY work_ms - 180000))
    FILTER (WHERE work_ms > 180000) AS overrun_p50_ms,
  round(percentile_cont(0.9) WITHIN GROUP (ORDER BY work_ms - 180000))
    FILTER (WHERE work_ms > 180000) AS overrun_p90_ms
FROM runs;

-- 4. Retries inflate startedAt->completedAt. Count runs that were retried so
--    they are not read as slow searches.
SELECT
  "retryCount",
  count(*) AS runs,
  round(percentile_cont(0.9) WITHIN GROUP (
    ORDER BY EXTRACT(EPOCH FROM ("completedAt" - "startedAt")) * 1000)) AS work_p90_ms
FROM "ProcessingJob"
WHERE type = 'MATCH_ICP_CHANNELS'
  AND "startedAt" IS NOT NULL
  AND "completedAt" IS NOT NULL
  AND "createdAt" > now() - interval '14 days'
GROUP BY "retryCount"
ORDER BY "retryCount";
