import type { VerificationOutcomeSummary } from "@/lib/jobs/verify-summary";

export type JobStatTone = "green" | "red" | "amber";

export type JobStat = {
  label: string;
  value: number;
  tone?: JobStatTone;
  /** Hide when zero — secondary metrics only. */
  hideWhenZero?: boolean;
};

type JobLike = {
  type: string;
  status: string;
  processedRecords: number;
  successCount: number;
  noEmailCount: number;
  failureCount: number;
  duplicatesPrevented: number;
  retryCount: number;
  totalRecords: number;
  payload?: {
    outcome?: Partial<VerificationOutcomeSummary> | null;
  } | null;
};

const TYPE_LABELS: Record<string, string> = {
  DISCOVER_CREATORS: "Discover creators",
  IMPORT_CHANNELS: "Import channels",
  IMPORT_COMPANIES: "Import companies",
  DISCOVER_WEBSITES: "Find websites",
  FIND_CONTACT_PAGES: "Find contact pages",
  EXTRACT_EMAILS: "Find public emails",
  VERIFY_EMAILS: "Verify emails",
  EXPORT_RESULTS: "Export results",
  MATCH_ICP_CHANNELS: "Match ICP channels",
  PRUNE_INACTIVE_CHANNELS: "Prune inactive channels",
  BUILD_ICP_CSV: "Build ICP import CSV",
  HARVEST_ICP_CHANNELS: "Harvest ICP channels",
  INGEST_HF_CHANNELS: "Ingest Hugging Face channels",
};

const STATUS_LABELS: Record<string, string> = {
  QUEUED: "Queued",
  RUNNING: "Running",
  COMPLETED: "Completed",
  PARTIALLY_COMPLETED: "Partially completed",
  FAILED: "Failed",
  CANCELLED: "Cancelled",
};

/**
 * Background sweeps the worker starts on a schedule. They are not operator
 * jobs: one every 30 minutes would push a person's import off the first page of
 * Processing jobs and off the dashboard. Their live state lives on the
 * dashboard cards, and `?type=HARVEST_ICP_CHANNELS` (or `INGEST_HF_CHANNELS`)
 * lists them here.
 */
export const BACKGROUND_JOB_TYPES = ["HARVEST_ICP_CHANNELS", "INGEST_HF_CHANNELS"] as const;

const HELP: Record<string, string> = {
  DISCOVER_CREATORS:
    "Creators saved are new channels written to the catalog. Duplicates were skipped because the channel was already stored. Without a public email means the channel was saved with no address found yet.",
  IMPORT_CHANNELS:
    "Channels imported are rows written from the CSV. Duplicates already existed in the catalog. Without a public email means the import had no address for that channel.",
  IMPORT_COMPANIES:
    "Companies added are new leads. Duplicates share an email already in the catalog. Skipped rows had no usable email and were not imported.",
  DISCOVER_WEBSITES:
    "Each creator is checked for an official website and public contact pages. No public email means the crawl finished without finding an address.",
  FIND_CONTACT_PAGES:
    "Each creator is checked for public contact pages. No public email means the crawl finished without finding an address.",
  EXTRACT_EMAILS:
    "Each creator is checked for public emails (description, website, mailto). No public email means the crawl finished without finding an address. Duplicate emails were already stored.",
  VERIFY_EMAILS:
    "Verified = inbox accepted by the provider. Rejected = invalid / unreachable. Unconfirmed = catch-all or inconclusive. Provider errors are API failures, not Instantly “invalid” results.",
  EXPORT_RESULTS: "Rows exported are lines written to the download file for the chosen scope.",
  MATCH_ICP_CHANNELS:
    "Matched channels fit this brand ICP. Inspected is how many candidates were looked at during the run.",
  PRUNE_INACTIVE_CHANNELS:
    "This sweep refreshes activity from the YouTube uploads feed. A channel whose newest upload is outside the 6-month window is removed, unless an advertiser already received it or a person saved it in a contact list — those are kept and dated. Feed-unavailable channels are counted as skipped and kept. Open record details for examples.",
  BUILD_ICP_CSV:
    "Searches the taxonomy via Invidious (or YouTube), keeps PUBLIC 5k–1M channels with a declared About country and not already in the catalog, writes a staged CSV, then queues an import. Cancel stops the build; rows already flushed stay on disk until the next run.",
  HARVEST_ICP_CHANNELS:
    "Searches one taxonomy slice through Invidious and writes the channels straight to the catalog — no CSV. A channel is kept only when its public contact is found first, so nothing is stored and then deleted. The worker repeats this continuously, one slice at a time, and pauses after a rate limit.",
  INGEST_HF_CHANNELS:
    "Samples a public Hugging Face dataset of YouTube channels, browses each one through the catalog source, and writes the channels inside the 5k–1M band with a usable contact straight to the catalog. It uses the harvest's own writer, so every row arrives with its ICP profile, domain, match criteria and embedding. The worker repeats it on a schedule, and yields to the harvest, a Discover search and an ICP match.",
};

export function jobTypeLabel(type: string) {
  return TYPE_LABELS[type] ?? type.replaceAll("_", " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
}

export function jobStatusLabel(status: string) {
  return STATUS_LABELS[status] ?? status.replaceAll("_", " ");
}

export function jobHelpText(type: string) {
  return HELP[type] ?? null;
}

function withRetries(stats: JobStat[], retryCount: number): JobStat[] {
  return [...stats, { label: "Retries", value: retryCount, hideWhenZero: true }];
}

function verifyStats(job: JobLike, outcome?: Partial<VerificationOutcomeSummary> | null): JobStat[] {
  const fromPayload = job.payload?.outcome;
  const verified = outcome?.verified ?? fromPayload?.verified ?? 0;
  const invalid = outcome?.invalid ?? fromPayload?.invalid ?? 0;
  const unknown = outcome?.unknown ?? fromPayload?.unknown ?? 0;
  const needsReview = outcome?.needsReview ?? fromPayload?.needsReview ?? 0;
  const notFound = outcome?.notFound ?? fromPayload?.notFound ?? 0;
  const creatorsDropped = outcome?.creatorsDropped ?? fromPayload?.creatorsDropped ?? 0;
  return withRetries(
    [
      { label: "Checked", value: job.processedRecords },
      { label: "Verified", value: verified, tone: "green" },
      { label: "Rejected", value: invalid, tone: "red" },
      { label: "Unconfirmed", value: unknown, tone: "amber" },
      { label: "Needs review", value: needsReview, tone: "amber", hideWhenZero: true },
      { label: "Not found", value: notFound, hideWhenZero: true },
      { label: "Provider errors", value: job.failureCount },
      { label: "Creators dropped", value: creatorsDropped, hideWhenZero: true },
    ],
    job.retryCount,
  );
}

/** Stats cards for the job detail page. */
export function jobDetailStats(
  job: JobLike,
  options?: { verificationOutcome?: Partial<VerificationOutcomeSummary> | null },
): JobStat[] {
  switch (job.type) {
    case "VERIFY_EMAILS":
      return verifyStats(job, options?.verificationOutcome);
    case "DISCOVER_CREATORS":
      return withRetries(
        [
          { label: "Creators saved", value: job.successCount, tone: "green" },
          { label: "Without a public email", value: job.noEmailCount },
          { label: "Already in catalog", value: job.duplicatesPrevented },
          { label: "Errors", value: job.failureCount, tone: job.failureCount ? "red" : undefined },
          { label: "Channels processed", value: job.processedRecords },
        ],
        job.retryCount,
      );
    case "IMPORT_CHANNELS":
      return withRetries(
        [
          { label: "Channels imported", value: job.successCount, tone: "green" },
          { label: "Without a public email", value: job.noEmailCount },
          { label: "Duplicates skipped", value: job.duplicatesPrevented },
          { label: "Errors", value: job.failureCount, tone: job.failureCount ? "red" : undefined },
          { label: "Rows processed", value: job.processedRecords },
        ],
        job.retryCount,
      );
    case "IMPORT_COMPANIES":
      return withRetries(
        [
          { label: "Companies added", value: job.successCount, tone: "green" },
          { label: "Rows read", value: job.processedRecords },
          { label: "Duplicates skipped", value: job.duplicatesPrevented },
          { label: "Skipped (no email)", value: job.failureCount, tone: job.failureCount ? "amber" : undefined },
        ],
        job.retryCount,
      );
    case "DISCOVER_WEBSITES":
    case "FIND_CONTACT_PAGES":
    case "EXTRACT_EMAILS":
      return withRetries(
        [
          { label: "Creators checked", value: job.processedRecords },
          { label: "Finished without error", value: job.successCount, tone: "green" },
          { label: "No public email", value: job.noEmailCount },
          { label: "Duplicate emails skipped", value: job.duplicatesPrevented, hideWhenZero: true },
          { label: "Errors", value: job.failureCount, tone: job.failureCount ? "red" : undefined },
        ],
        job.retryCount,
      );
    case "EXPORT_RESULTS":
      return withRetries(
        [
          { label: "Rows exported", value: job.successCount, tone: "green" },
          { label: "Errors", value: job.failureCount, tone: job.failureCount ? "red" : undefined },
        ],
        job.retryCount,
      );
    case "MATCH_ICP_CHANNELS":
      return withRetries(
        [
          { label: "Channels matched", value: job.successCount, tone: "green" },
          { label: "Channels inspected", value: job.processedRecords },
          { label: "Errors", value: job.failureCount, tone: job.failureCount ? "red" : undefined },
        ],
        job.retryCount,
      );
    case "PRUNE_INACTIVE_CHANNELS":
      return withRetries(
        [
          { label: "Channels scanned", value: job.processedRecords },
          { label: "Feed unavailable", value: job.failureCount, tone: job.failureCount ? "amber" : undefined },
          { label: "Marked removed", value: job.successCount, hideWhenZero: true },
        ],
        job.retryCount,
      );
    case "BUILD_ICP_CSV":
      return withRetries(
        [
          { label: "Channels in CSV", value: job.successCount, tone: "green" },
          { label: "Candidates checked", value: job.processedRecords },
          { label: "Lookup errors", value: job.failureCount, tone: job.failureCount ? "amber" : undefined },
        ],
        job.retryCount,
      );
    case "HARVEST_ICP_CHANNELS":
      return withRetries(
        [
          { label: "Channels kept", value: job.successCount, tone: "green" },
          { label: "Candidates checked", value: job.processedRecords },
          { label: "Already in catalog", value: job.duplicatesPrevented, hideWhenZero: true },
          { label: "Lookup errors", value: job.failureCount, tone: job.failureCount ? "amber" : undefined },
        ],
        job.retryCount,
      );
    case "INGEST_HF_CHANNELS":
      return withRetries(
        [
          { label: "Channels kept", value: job.successCount, tone: "green" },
          { label: "Candidates browsed", value: job.processedRecords },
          { label: "No usable contact", value: job.noEmailCount, hideWhenZero: true },
          { label: "Already in catalog", value: job.duplicatesPrevented, hideWhenZero: true },
          { label: "Lookup errors", value: job.failureCount, tone: job.failureCount ? "amber" : undefined },
        ],
        job.retryCount,
      );
    default:
      return withRetries(
        [
          { label: "Processed", value: job.processedRecords },
          { label: "Succeeded", value: job.successCount, tone: "green" },
          { label: "Without email", value: job.noEmailCount, hideWhenZero: true },
          { label: "Errors", value: job.failureCount, tone: job.failureCount ? "red" : undefined },
          { label: "Duplicates skipped", value: job.duplicatesPrevented, hideWhenZero: true },
        ],
        job.retryCount,
      );
  }
}

export function visibleJobStats(stats: JobStat[]) {
  return stats.filter((stat) => !(stat.hideWhenZero && stat.value === 0));
}

/** One-line summary under a job card in the list. */
export function jobListSummary(job: JobLike): string {
  switch (job.type) {
    case "VERIFY_EMAILS": {
      const outcome = job.payload?.outcome;
      if (outcome && typeof outcome.verified === "number") {
        return `${outcome.verified} verified · ${outcome.invalid ?? 0} rejected · ${outcome.unknown ?? 0} unconfirmed · ${job.failureCount} provider errors`;
      }
      return `${job.processedRecords} checked · ${job.failureCount} provider errors · open for verified vs rejected`;
    }
    case "DISCOVER_CREATORS":
      return `${job.successCount} creators saved · ${job.noEmailCount} without email · ${job.duplicatesPrevented} already in catalog · ${job.failureCount} errors`;
    case "IMPORT_CHANNELS":
      return `${job.successCount} channels imported · ${job.noEmailCount} without email · ${job.duplicatesPrevented} duplicates · ${job.failureCount} errors`;
    case "IMPORT_COMPANIES":
      return `${job.successCount} companies added · ${job.duplicatesPrevented} duplicates · ${job.failureCount} skipped · ${job.processedRecords} rows read`;
    case "DISCOVER_WEBSITES":
    case "FIND_CONTACT_PAGES":
    case "EXTRACT_EMAILS":
      return `${job.processedRecords} checked · ${job.noEmailCount} no public email · ${job.failureCount} errors`;
    case "EXPORT_RESULTS":
      return `${job.successCount} rows exported · ${job.failureCount} errors`;
    case "MATCH_ICP_CHANNELS":
      return `${job.successCount} matched · ${job.processedRecords} inspected · ${job.failureCount} errors`;
    case "PRUNE_INACTIVE_CHANNELS":
      return `${job.processedRecords} scanned · ${job.failureCount} feed unavailable · open for details`;
    case "BUILD_ICP_CSV":
      return `${job.successCount} in CSV · ${job.processedRecords} checked · ${job.failureCount} lookup errors`;
    case "HARVEST_ICP_CHANNELS":
      return `${job.successCount} kept · ${job.processedRecords} checked · ${job.duplicatesPrevented} already in catalog · ${job.failureCount} errors`;
    case "INGEST_HF_CHANNELS":
      return `${job.successCount} kept · ${job.processedRecords} browsed · ${job.noEmailCount} no usable contact · ${job.duplicatesPrevented} already in catalog · ${job.failureCount} errors`;
    default:
      return `${job.successCount} succeeded · ${job.failureCount} errors · ${job.processedRecords} processed`;
  }
}
