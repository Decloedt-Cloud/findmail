import { emailStatusLabel } from "@/lib/email/status";

export type JobItemOutcomeTone = "green" | "red" | "amber" | "muted";

export type JobItemOutcomeView = {
  id: string;
  subject: string;
  subjectHref: string | null;
  outcome: string;
  reason: string;
  tone: JobItemOutcomeTone;
  itemStatus: string;
};

type RawItem = {
  id: string;
  externalKey: string;
  status: string;
  lastError: string | null;
  result: unknown;
  creatorId: string | null;
  creator?: { id: string; channelName: string } | null;
  /** Resolved label for VERIFY_EMAILS when result has no email yet. */
  emailAddress?: string | null;
};

type ResultBag = {
  status?: string;
  provider?: string;
  rawStatus?: string;
  email?: string;
  creatorDropped?: boolean;
  reason?: string;
  duplicate?: boolean;
  reused?: boolean;
  dropped?: string;
  emails?: number;
  notes?: string[];
  rows?: number;
  /** MATCH_ICP_CHANNELS: the funnel's own verdict for this channel. */
  outcome?: string;
  input?: { channelName?: string; channelUrl?: string; email?: string };
};

function asResult(value: unknown): ResultBag {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as ResultBag;
}

function verifyReason(status: string | undefined, rawStatus: string | undefined, creatorDropped: boolean | undefined) {
  if (status === "VERIFIED") {
    return rawStatus
      ? `Provider marked this inbox as valid (${rawStatus}).`
      : "Provider marked this inbox as valid.";
  }
  if (status === "INVALID") {
    const base = rawStatus
      ? `Provider marked this address as invalid (${rawStatus}).`
      : "Provider marked this address as invalid.";
    return creatorDropped ? `${base} Creator dropped — no remaining usable contact.` : base;
  }
  if (status === "UNKNOWN") {
    return rawStatus
      ? `Provider could not confirm this inbox (${rawStatus}). Often a catch-all domain.`
      : "Provider could not confirm this inbox. Often a catch-all domain.";
  }
  if (status === "NEEDS_REVIEW") {
    return rawStatus
      ? `Provider asked for a manual review (${rawStatus}).`
      : "Provider asked for a manual review.";
  }
  if (status === "NOT_FOUND") {
    return "Provider reported the address as not found.";
  }
  return rawStatus ? `Provider returned ${rawStatus}.` : "Verification finished.";
}

function discoverReason(result: ResultBag) {
  if (result.reason) return result.reason;
  if (result.dropped) {
    return "Dropped after save — no usable email, social profile, or channel ICP left.";
  }
  if (result.reused) return "Reused an on-topic creator already in the catalog.";
  if (result.duplicate) return "Channel was already in the catalog — existing record was updated / kept.";
  if (typeof result.emails === "number") {
    if (result.emails > 0) return `Saved with ${result.emails} public email${result.emails === 1 ? "" : "s"}.`;
    return "Saved without a public email yet.";
  }
  return "Channel processed.";
}

function emailFindReason(result: ResultBag) {
  if (result.reason) return result.reason;
  const notes = Array.isArray(result.notes) ? result.notes.filter(Boolean) : [];
  if (typeof result.emails === "number" && result.emails > 0) {
    const base = `Found ${result.emails} public email${result.emails === 1 ? "" : "s"}.`;
    return notes.length ? `${base} ${notes.slice(0, 2).join(" ")}` : base;
  }
  if (notes.length) return `No public email found. ${notes.slice(0, 2).join(" ")}`;
  return "No public email found on the channel description or linked sites.";
}

function importReason(result: ResultBag) {
  if (result.reason) return result.reason;
  if (result.duplicate) return "Channel was already in the catalog — treated as a duplicate.";
  return "Channel imported from the CSV.";
}

/**
 * Turn a stored job item into a human-readable outcome + reason.
 * Works for older jobs that only stored flags (duplicate, status, …).
 */
export function describeJobItem(jobType: string, item: RawItem): JobItemOutcomeView {
  const result = asResult(item.result);
  const creatorName = item.creator?.channelName?.trim() || null;
  const creatorHref = item.creatorId ? `/creators/${item.creatorId}` : item.creator?.id ? `/creators/${item.creator.id}` : null;

  if (item.status === "FAILED") {
    return {
      id: item.id,
      subject: result.email || result.input?.email || result.input?.channelName || creatorName || item.emailAddress || item.externalKey,
      subjectHref: creatorHref,
      outcome: "Error",
      reason: item.lastError?.trim() || "This record failed. See the error summary for details.",
      tone: "red",
      itemStatus: item.status,
    };
  }

  if (item.status === "CANCELLED") {
    return {
      id: item.id,
      subject: result.email || creatorName || item.externalKey,
      subjectHref: creatorHref,
      outcome: "Cancelled",
      reason: "This record was not finished because the job was cancelled.",
      tone: "muted",
      itemStatus: item.status,
    };
  }

  if (jobType === "VERIFY_EMAILS") {
    const status = result.status;
    const outcome =
      status === "VERIFIED"
        ? "Verified"
        : status === "INVALID"
          ? "Rejected"
          : status === "UNKNOWN"
            ? "Unconfirmed"
            : status
              ? emailStatusLabel(status)
              : "Checked";
    const tone: JobItemOutcomeTone =
      status === "VERIFIED" ? "green" : status === "INVALID" ? "red" : status === "UNKNOWN" || status === "NEEDS_REVIEW" ? "amber" : "muted";
    return {
      id: item.id,
      subject: result.email || item.emailAddress || item.externalKey,
      subjectHref: creatorHref,
      outcome,
      reason: result.reason || verifyReason(status, result.rawStatus, result.creatorDropped),
      tone,
      itemStatus: item.status,
    };
  }

  if (jobType === "DISCOVER_CREATORS") {
    let outcome = "Saved";
    let tone: JobItemOutcomeTone = "green";
    if (result.dropped) {
      outcome = "Dropped";
      tone = "amber";
    } else if (result.reused) {
      outcome = "Reused";
      tone = "muted";
    } else if (result.duplicate) {
      outcome = "Already in catalog";
      tone = "amber";
    }
    return {
      id: item.id,
      subject: creatorName || item.externalKey,
      subjectHref: creatorHref,
      outcome,
      reason: discoverReason(result),
      tone,
      itemStatus: item.status,
    };
  }

  if (jobType === "IMPORT_CHANNELS") {
    const outcome = result.duplicate ? "Duplicate skipped" : "Imported";
    return {
      id: item.id,
      subject: result.input?.channelName || creatorName || result.input?.channelUrl || item.externalKey,
      subjectHref: creatorHref,
      outcome,
      reason: importReason(result),
      tone: result.duplicate ? "amber" : "green",
      itemStatus: item.status,
    };
  }

  if (jobType === "DISCOVER_WEBSITES" || jobType === "FIND_CONTACT_PAGES" || jobType === "EXTRACT_EMAILS") {
    const found = typeof result.emails === "number" && result.emails > 0;
    return {
      id: item.id,
      subject: creatorName || item.externalKey,
      subjectHref: creatorHref,
      outcome: found ? "Email found" : "No public email",
      reason: emailFindReason(result),
      tone: found ? "green" : "amber",
      itemStatus: item.status,
    };
  }

  if (jobType === "MATCH_ICP_CHANNELS") {
    const outcome = result.outcome?.trim() || "Inspected";
    const tone: JobItemOutcomeTone =
      outcome === "Matched" ? "green" : outcome === "In band" || outcome === "Already proposed" ? "muted" : "amber";
    return {
      id: item.id,
      subject: result.input?.channelName || creatorName || item.externalKey,
      subjectHref: creatorHref,
      outcome,
      reason: result.reason?.trim() || "Checked against this brand's ICP.",
      tone,
      itemStatus: item.status,
    };
  }

  if (jobType === "EXPORT_RESULTS") {
    return {
      id: item.id,
      subject: "Export file",
      subjectHref: null,
      outcome: "Exported",
      reason: typeof result.rows === "number" ? `${result.rows} row${result.rows === 1 ? "" : "s"} written to the download file.` : "Export finished.",
      tone: "green",
      itemStatus: item.status,
    };
  }

  return {
    id: item.id,
    subject: creatorName || result.email || item.externalKey,
    subjectHref: creatorHref,
    outcome: item.status === "COMPLETED" ? "Done" : item.status.replaceAll("_", " "),
    reason: result.reason || "Record processed.",
    tone: "muted",
    itemStatus: item.status,
  };
}

export type PayloadSample = {
  subject: string;
  outcome: string;
  reason: string;
};

/** Samples stored on jobs that do not create one JobItem per row (companies / prune). */
export function samplesFromPayload(payload: unknown): PayloadSample[] {
  if (!payload || typeof payload !== "object") return [];
  const samples = (payload as { samples?: unknown }).samples;
  if (!Array.isArray(samples)) return [];
  return samples.flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const item = row as Partial<PayloadSample>;
    if (!item.subject || !item.outcome || !item.reason) return [];
    return [{ subject: String(item.subject), outcome: String(item.outcome), reason: String(item.reason) }];
  });
}

export function pushSample(samples: PayloadSample[], sample: PayloadSample, cap = 100) {
  if (samples.length >= cap) return;
  samples.push(sample);
}
