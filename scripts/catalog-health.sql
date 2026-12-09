-- Catalog health: can a match run actually answer from what is stored?
--
-- `reuseStoredCreators` prefers the vector path. When the embedding provider
-- fails it falls back to `mode = "domain"`, which only sees channels carrying a
-- stored `channelDomain`. If domain coverage is thin, every run is forced into a
-- live YouTube search: slower, and far more likely to come back with nothing.
--
-- Run with:  docker compose exec -T postgres psql -U findmail -d findmail -f /path/catalog-health.sql
-- Nothing here writes.

-- 1. Embedding coverage by model. A row with no model was stored while the
--    provider was down, or never embedded at all: the vector path cannot see it.
SELECT
  coalesce("embeddingModel", '(none)') AS model,
  count(*) AS channels,
  count(*) FILTER (WHERE embedding IS NULL) AS without_vector
FROM "Creator"
WHERE hidden = false
GROUP BY 1
ORDER BY channels DESC;

-- 2. What the vector path can reach, versus what the domain fallback can reach.
SELECT
  count(*) AS visible_channels,
  count(*) FILTER (WHERE "channelIcp" IS NOT NULL) AS with_icp,
  count(*) FILTER (WHERE "channelDomain" IS NOT NULL) AS with_domain,
  count(*) FILTER (WHERE embedding IS NOT NULL AND "embeddingModel" = '@cf/baai/bge-base-en-v1.5')
    AS vector_searchable,
  count(*) FILTER (WHERE "lastActiveAt" IS NOT NULL) AS with_activity
FROM "Creator"
WHERE hidden = false;

-- 3. The intersection the domain fallback actually queries: domain defined,
--    ICP defined, and recent activity (6 months, `ACTIVE_WINDOW_MONTHS`) —
--    otherwise `catalogWhere` filters it out. Keep this in step with that
--    constant; SQL cannot read it.
SELECT count(*) AS domain_fallback_pool
FROM "Creator" c
WHERE c.hidden = false
  AND c."subscriberVisibility" = 'PUBLIC'
  AND c."subscriberCount" >= 5000
  AND c."subscriberCount" <= 1000000
  AND c."channelIcp" IS NOT NULL
  AND c."channelDomain" IS NOT NULL
  AND c."lastActiveAt" >= now() - interval '6 months';

-- 4. Domain coverage by top-level branch. A branch with no channels cannot be
--    answered from the catalog at all.
SELECT
  split_part("channelDomain"->>'path', '/', 1) AS branch,
  count(*) AS channels,
  round(avg(("channelDomain"->>'confidence')::float8)::numeric, 2) AS avg_confidence
FROM "Creator"
WHERE hidden = false AND "channelDomain" IS NOT NULL
GROUP BY 1
ORDER BY channels DESC
LIMIT 25;

-- 5. The debt accrued during the outage: channels stored recently with no
--    vector. `scripts/backfill-creator-embeddings.ts` repairs these once the
--    provider is back.
SELECT
  date_trunc('hour', "createdAt") AS hour,
  count(*) AS stored,
  count(*) FILTER (WHERE embedding IS NULL) AS no_vector
FROM "Creator"
WHERE "createdAt" > now() - interval '72 hours'
GROUP BY 1
ORDER BY 1 DESC
LIMIT 30;

-- 6. Did any match run actually start in the window the logs covered?
SELECT
  date_trunc('hour', "createdAt") AS hour,
  count(*) AS runs,
  count(*) FILTER (WHERE "startedAt" IS NOT NULL) AS picked_up,
  count(*) FILTER (WHERE "completedAt" IS NOT NULL) AS finished
FROM "ProcessingJob"
WHERE type = 'MATCH_ICP_CHANNELS'
  AND "createdAt" > now() - interval '48 hours'
GROUP BY 1
ORDER BY 1 DESC;
