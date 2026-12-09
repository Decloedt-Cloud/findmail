-- A Hugging Face ingest now survives a restart instead of starting over.
--
-- The worker is killed ten seconds after `docker compose up -d` sends SIGTERM,
-- and an ingest runs for up to twelve hours. Without a durable list of what the
-- run sampled, the restarted job re-read the dataset and re-browsed every
-- channel the previous attempt had already settled. The successful ones were
-- cheap (they were in the catalog already), but the rejected ones — most of the
-- sample, since roughly ten in a hundred have a usable contact — cost a full
-- browse each, every time.
--
-- One row per sampled channel: the `HfChannel` payload the enrich loop still
-- needs (country, declared links), whether it is settled, and how it ended, so a
-- resumed run rebuilds its counters instead of reporting zeros.

CREATE TABLE IF NOT EXISTS "JobCandidate" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "channelId" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "doneAt" TIMESTAMP(3),
    "outcome" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "JobCandidate_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "JobCandidate_jobId_position_key"
    ON "JobCandidate"("jobId", "position");

CREATE INDEX IF NOT EXISTS "JobCandidate_jobId_doneAt_idx"
    ON "JobCandidate"("jobId", "doneAt");

ALTER TABLE "JobCandidate"
    ADD CONSTRAINT "JobCandidate_jobId_fkey"
    FOREIGN KEY ("jobId") REFERENCES "ProcessingJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;
