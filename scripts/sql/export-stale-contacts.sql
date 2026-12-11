-- Keeps the paid contact data of the stale creators outside the database.
--
-- Read-only, and optional. Run it BEFORE delete-stale-channels.sql: the delete
-- takes the verified emails with the row, and a channel that uploads again comes
-- back with none of it.
--
--   docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f -' \
--     < scripts/sql/export-stale-contacts.sql > stale-contacts-$(date +%F).csv
--
-- One row per usable address. `\copy ... TO STDOUT` writes the CSV to the
-- terminal, and the shell redirect above lands it on the host rather than inside
-- the container, where the next deploy would delete it.
--
-- The scope matches the delete exactly: visible, measured, past the six-month
-- window, and not already delivered to an advertiser.

\set ON_ERROR_STOP on
\pset pager off

\copy (SELECT c."channelName", c."youtubeChannelId", c."channelUrl", c."subscriberCount", c."country", c."lastActiveAt"::date AS "lastUpload", e."emailAddress", e."verificationStatus" FROM "Creator" c JOIN "EmailContact" e ON e."creatorId" = c.id WHERE c.hidden = false AND c."lastActiveAt" IS NOT NULL AND c."lastActiveAt" < now() - interval '6 months' AND NOT EXISTS (SELECT 1 FROM "IcpChannelMatch" m WHERE m."creatorId" = c.id) AND NOT EXISTS (SELECT 1 FROM "ContactListMember" l WHERE l."creatorId" = c.id) AND e."verificationStatus" NOT IN ('INVALID', 'NOT_FOUND') AND e."isThirdParty" = false AND e."emailAddress" <> '' ORDER BY c."subscriberCount" DESC) TO STDOUT WITH (FORMAT csv, HEADER true)
