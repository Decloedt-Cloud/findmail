"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { toast } from "sonner";
import { api } from "@/lib/client";
import type { JobItemOutcomeTone, JobItemOutcomeView } from "@/lib/jobs/item-outcome";
import {
  jobDetailStats,
  jobHelpText,
  jobStatusLabel,
  jobTypeLabel,
  visibleJobStats,
  type JobStatTone,
} from "@/lib/jobs/presentation";
import { formatDateTime } from "@/lib/utils";
import type { JobRow } from "@/lib/types";
import { Badge, statusTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/feedback";
import { Pagination } from "@/components/ui/pagination";

type VerificationOutcome = {
  verified: number;
  invalid: number;
  unknown: number;
  needsReview: number;
  notFound: number;
  creatorsDropped: number;
};

type Detail = JobRow & {
  type: string;
  errors: { id: string; message: string; recordKey: string | null; createdAt: string }[];
  importBatch?: { id: string; errorCount: number; duplicateCount: number; errorReportPath: string | null } | null;
  verificationOutcome?: VerificationOutcome | null;
  itemOutcomes?: JobItemOutcomeView[];
  itemOutcomesMeta?: {
    total: number;
    page: number;
    pageSize: number;
    source: "items" | "samples";
  };
};

export default function JobDetailPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const [job, setJob] = useState<Detail | null>(null);
  const [itemsPage, setItemsPage] = useState(1);
  const [itemsLoading, setItemsLoading] = useState(false);
  const recordsRef = useRef<HTMLElement | null>(null);

  const load = useCallback(
    async (page = itemsPage) => {
      const result = await api<{ job: Detail }>(`/api/jobs/${params.id}?itemsPage=${page}`);
      setJob(result.job);
      if (result.job.itemOutcomesMeta?.page) setItemsPage(result.job.itemOutcomesMeta.page);
    },
    [itemsPage, params.id],
  );

  useEffect(() => {
    let cancelled = false;
    setItemsLoading(true);
    const pull = () =>
      api<{ job: Detail }>(`/api/jobs/${params.id}?itemsPage=${itemsPage}`)
        .then((result) => {
          if (cancelled) return;
          setJob(result.job);
        })
        .finally(() => {
          if (!cancelled) setItemsLoading(false);
        });
    void pull();
    const timer = window.setInterval(() => {
      // Background refresh keeps progress fresh without resetting the pager.
      void api<{ job: Detail }>(`/api/jobs/${params.id}?itemsPage=${itemsPage}`).then((result) => {
        if (!cancelled) setJob(result.job);
      });
    }, 4000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [params.id, itemsPage]);

  function goToItemsPage(next: number) {
    setItemsPage(next);
    recordsRef.current?.scrollIntoView({ behavior: "auto", block: "start" });
  }

  if (!job) return null;
  const waiting = job.status === "QUEUED";
  const stats = visibleJobStats(jobDetailStats(job, { verificationOutcome: job.verificationOutcome }));
  const help = jobHelpText(job.type);
  const outcomes = job.itemOutcomes ?? [];
  const meta = job.itemOutcomesMeta ?? {
    total: outcomes.length,
    page: itemsPage,
    pageSize: Math.max(outcomes.length, 1),
    source: "items" as const,
  };
  const outcomePages = Math.max(1, Math.ceil(meta.total / Math.max(meta.pageSize, 1)));
  const showPager = meta.total > meta.pageSize;
  const from = meta.total === 0 ? 0 : (meta.page - 1) * meta.pageSize + 1;
  const to = Math.min(meta.page * meta.pageSize, meta.total);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">{job.name}</h1>
          <p className="text-sm text-muted-foreground">
            {jobTypeLabel(job.type)} · started {formatDateTime(job.startedAt)} · finished {formatDateTime(job.completedAt)}
          </p>
        </div>
        <Badge tone={statusTone(job.status)}>{jobStatusLabel(job.status)}</Badge>
      </div>
      {waiting ? (
        <p className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-950 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100">
          Queued. Start the worker with <code>npm run worker</code> if it is not already running.
        </p>
      ) : null}
      <Progress value={job.progress} />

      <dl className="grid gap-3 text-sm sm:grid-cols-3 lg:grid-cols-4">
        {stats.map((stat) => (
          <Stat key={stat.label} label={stat.label} value={stat.value} tone={stat.tone} />
        ))}
      </dl>

      {help ? <p className="text-sm text-muted-foreground">{help}</p> : null}

      {job.errorSummary ? <p className="text-sm text-destructive">{job.errorSummary}</p> : null}
      <div className="flex flex-wrap gap-2">
        {job.status === "QUEUED" || job.status === "RUNNING" ? (
          <Button
            variant="outline"
            onClick={async () => {
              await api(`/api/jobs/${job.id}/cancel`, { method: "POST" });
              toast.success("Cancellation requested");
              await load();
            }}
          >
            Cancel
          </Button>
        ) : null}
        {job.status === "FAILED" || job.status === "PARTIALLY_COMPLETED" ? (
          <Button
            onClick={async () => {
              try {
                await api(`/api/jobs/${job.id}/retry`, { method: "POST" });
                toast.success("Retry queued");
                await load();
              } catch (error) {
                toast.error(error instanceof Error ? error.message : "Retry failed");
              }
            }}
          >
            Retry failed records
          </Button>
        ) : null}
        {job.importBatch?.errorReportPath ? (
          <a className="inline-flex h-10 items-center rounded-lg border px-4 text-sm font-medium" href={`/api/imports/${job.importBatch.id}/errors`}>
            Download error report
          </a>
        ) : null}
        <Button variant="ghost" onClick={() => router.push("/jobs")}>
          All jobs
        </Button>
      </div>

      <section ref={recordsRef} className="space-y-3">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div>
            <h2 className="font-medium">Record details</h2>
            <p className="text-sm text-muted-foreground">
              {meta.source === "samples"
                ? "Sample of skipped / notable rows from this run (capped). Large CSV imports do not store every row."
                : "Why each record was verified, skipped, reused, or failed."}
            </p>
          </div>
          {meta.total > 0 ? (
            <p className="text-xs tabular-nums text-muted-foreground">
              {from}–{to} of {meta.total}
              {itemsLoading ? " · Loading…" : ""}
            </p>
          ) : null}
        </div>
        {outcomes.length === 0 ? (
          <p className="text-sm text-muted-foreground">No per-record details stored for this job yet.</p>
        ) : (
          <ul className="divide-y rounded-xl border bg-card">
            {outcomes.map((row) => (
              <li key={row.id} className="flex flex-col gap-1 px-3 py-2.5 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
                <div className="min-w-0 space-y-0.5">
                  {row.subjectHref ? (
                    <Link href={row.subjectHref} className="block truncate text-sm font-medium underline-offset-4 hover:underline">
                      {row.subject}
                    </Link>
                  ) : (
                    <p className="truncate text-sm font-medium" dir="auto">
                      {row.subject}
                    </p>
                  )}
                  <p className="text-[13px] text-muted-foreground">{row.reason}</p>
                </div>
                <Badge tone={outcomeTone(row.tone)} className="w-fit shrink-0">
                  {row.outcome}
                </Badge>
              </li>
            ))}
          </ul>
        )}
        {showPager ? (
          <Pagination
            page={meta.page}
            pages={outcomePages}
            total={meta.total}
            pageSize={meta.pageSize}
            disabled={itemsLoading}
            onPage={goToItemsPage}
          />
        ) : null}
      </section>

      <section className="space-y-2">
        <h2 className="font-medium">Error summary</h2>
        {job.errors.length === 0 ? (
          <p className="text-sm text-muted-foreground">No errors recorded.</p>
        ) : (
          job.errors.map((error) => (
            <p key={error.id} className="rounded-lg border px-3 py-2 text-sm">
              {error.recordKey ? `${error.recordKey}: ` : ""}
              {error.message}
            </p>
          ))
        )}
      </section>
    </div>
  );
}

function outcomeTone(tone: JobItemOutcomeTone): "green" | "red" | "amber" | "muted" | "default" {
  if (tone === "green" || tone === "red" || tone === "amber" || tone === "muted") return tone;
  return "default";
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: JobStatTone }) {
  return (
    <div className="rounded-xl border bg-card p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p
        className={
          tone === "green"
            ? "text-xl font-semibold text-emerald-700 dark:text-emerald-300"
            : tone === "red"
              ? "text-xl font-semibold text-red-700 dark:text-red-300"
              : tone === "amber"
                ? "text-xl font-semibold text-amber-700 dark:text-amber-300"
                : "text-xl font-semibold"
        }
      >
        {value}
      </p>
    </div>
  );
}
