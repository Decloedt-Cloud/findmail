import "@/lib/load-env";
import { Worker } from "bullmq";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { ensureFillPoolJob, FILL_CRON } from "@/lib/jobs/fill-pool";
import { ensureHarvestIcpJob, HARVEST_CRON } from "@/lib/jobs/harvest-icp";
import { ensureHfIngestJob, hfIngestCron, resumeInterruptedIngest } from "@/lib/jobs/hf-ingest";
import { ensurePruneInactiveJob } from "@/lib/jobs/prune-inactive";
import { CHANNEL_ICPS_CRON, ensureChannelIcpBackfillJob } from "@/lib/jobs/channel-icp-backfill";
import { recordJobFailure } from "@/lib/jobs/failure";
import { runProcessingJob } from "@/lib/jobs/runner";
import { QUEUE_NAME, getQueue } from "@/lib/jobs/queue";
import { getRedis } from "@/lib/redis";

const connection = getRedis();
if (!connection) {
  logger.error("worker stopped", { message: "REDIS_URL is not configured" });
  process.exit(1);
}

const concurrency = Math.max(1, Number(process.env.MAX_CONCURRENT_JOBS || 5));
const worker = new Worker(
  QUEUE_NAME,
  async (job) => {
    if (job.name === "schedule-prune-inactive") {
      await ensurePruneInactiveJob();
      return;
    }
    if (job.name === "schedule-fill-pool") {
      await ensureFillPoolJob();
      return;
    }
    if (job.name === "schedule-harvest-icp") {
      await ensureHarvestIcpJob();
      return;
    }
    if (job.name === "schedule-hf-ingest") {
      await ensureHfIngestJob();
      return;
    }
    if (job.name === "schedule-channel-icps") {
      await ensureChannelIcpBackfillJob();
      return;
    }
    await runProcessingJob(String(job.data.processingJobId), job.id);
  },
  { connection, concurrency, lockDuration: 10 * 60 * 1000 },
);

worker.on("failed", async (job, error) => {
  if (!job) return;
  if (job.name === "schedule-prune-inactive") {
    logger.error("inactive channel sweep was not queued", { message: error.message });
    return;
  }
  if (job.name === "schedule-fill-pool") {
    logger.error("creator pool was not queued", { message: error.message });
    return;
  }
  if (job.name === "schedule-harvest-icp") {
    logger.error("ICP harvest was not queued", { message: error.message });
    return;
  }
  if (job.name === "schedule-hf-ingest") {
    logger.error("Hugging Face ingest was not queued", { message: error.message });
    return;
  }
  if (job.name === "schedule-channel-icps") {
    logger.error("channel profile backfill was not queued", { message: error.message });
    return;
  }
  const maxAttempts = job.opts.attempts ?? 1;
  await recordJobFailure(
    {
      processingJobId: String(job.data.processingJobId),
      bullJobId: job.id ?? null,
      attemptsMade: job.attemptsMade,
      maxAttempts,
    },
    error.message,
  ).catch((err) => {
    logger.error("job failure was not recorded", {
      processingJobId: String(job.data.processingJobId),
      message: err instanceof Error ? err.message : "unknown",
    });
  });
});

worker.on("completed", (job) => {
  logger.info("job finished", { processingJobId: job.data.processingJobId });
});

async function shutdown() {
  await worker.close();
  await prisma.$disconnect();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

async function start() {
  const queue = getQueue();
  if (queue) {
    await queue.upsertJobScheduler(
      "prune-inactive-channels",
      { pattern: "15 4 * * *" },
      { name: "schedule-prune-inactive", data: {} },
    );
    await queue.upsertJobScheduler(
      "fill-creator-pool",
      { pattern: FILL_CRON },
      { name: "schedule-fill-pool", data: {} },
    );
    await queue.upsertJobScheduler(
      "harvest-icp-channels",
      { pattern: HARVEST_CRON },
      { name: "schedule-harvest-icp", data: {} },
    );
    const hfCron = hfIngestCron();
    if (hfCron) {
      await queue.upsertJobScheduler(
        "hf-ingest-channels",
        { pattern: hfCron },
        { name: "schedule-hf-ingest", data: {} },
      );
    } else {
      /* `HF_INGEST_CRON=off` turns the sweep off without leaving a stale
         scheduler firing every few minutes with nothing to do. */
      await queue.removeJobScheduler("hf-ingest-channels").catch(() => undefined);
    }
    await queue.upsertJobScheduler(
      "channel-icps-backfill",
      { pattern: CHANNEL_ICPS_CRON },
      { name: "schedule-channel-icps", data: {} },
    );
    await ensurePruneInactiveJob().catch((error) => {
      logger.error("inactive channel sweep was not queued", { message: error instanceof Error ? error.message : "unknown" });
    });
    await ensureHarvestIcpJob().catch((error) => {
      logger.error("ICP harvest was not queued", { message: error instanceof Error ? error.message : "unknown" });
    });
    /* A deploy kills the running ingest and leaves its job locked for ten
       minutes. This worker can work that row right now, so it does. */
    await resumeInterruptedIngest().catch((error) => {
      logger.error("interrupted ingest was not resumed", {
        message: error instanceof Error ? error.message : "unknown",
      });
    });
  }
  logger.info("worker started", { concurrency });
}

void start().catch((error) => {
  logger.error("worker stopped", { message: error instanceof Error ? error.message : "unknown" });
  process.exit(1);
});
