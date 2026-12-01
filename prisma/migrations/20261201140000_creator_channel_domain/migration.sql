-- Stored once per channel. Matching reads it instead of reclassifying every search.
ALTER TABLE "Creator" ADD COLUMN "channelDomain" JSONB;
