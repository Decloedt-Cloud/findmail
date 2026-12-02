"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { api } from "@/lib/client";
import { jobListSummary, jobStatusLabel, jobTypeLabel } from "@/lib/jobs/presentation";
import { formatDateTime } from "@/lib/utils";
import type { JobRow } from "@/lib/types";
import { Badge, statusTone } from "@/components/ui/badge";
import { FilterMenu } from "@/components/filter-menu";
import { Progress, EmptyState, Skeleton } from "@/components/ui/feedback";
import { Pagination } from "@/components/ui/pagination";

const PAGE_SIZE = 10;

const STATUS_OPTIONS = [
  { value: "QUEUED", label: "Queued" },
  { value: "RUNNING", label: "Running" },
  { value: "COMPLETED", label: "Completed" },
  { value: "PARTIALLY_COMPLETED", label: "Partially completed" },
  { value: "FAILED", label: "Failed" },
  { value: "CANCELLED", label: "Cancelled" },
];

export default function JobsPage() {
  const [jobs, setJobs] = useState<JobRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const pull = () => {
      const params = new URLSearchParams({
        page: String(page),
        pageSize: String(PAGE_SIZE),
      });
      if (status) params.set("status", status);
      return api<{ jobs: JobRow[]; total: number }>("/api/jobs?" + params.toString())
        .then((result) => {
          if (cancelled) return;
          setJobs(result.jobs);
          setTotal(result.total);
          setLoading(false);
        })
        .catch(() => {
          if (!cancelled) setLoading(false);
        });
    };
    void pull();
    const timer = window.setInterval(() => void pull(), 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [page, status]);

  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Processing jobs</h1>
        <p className="text-sm text-muted-foreground">
          Jobs stay queued until the worker process is running with Redis. Open a job for counts that match what that
          task actually does.
        </p>
      </div>
      <div className="max-w-xs">
        <FilterMenu
          value={status}
          placeholder="Any status"
          options={STATUS_OPTIONS}
          onChange={(value) => {
            setStatus(value);
            setPage(1);
            setLoading(true);
          }}
        />
      </div>
      {loading ? (
        <Skeleton className="h-40" />
      ) : jobs.length === 0 ? (
        <EmptyState title="No jobs yet" body="Discovery, imports, email finding, verification, and exports appear here." />
      ) : (
        <div className="space-y-3">
          {jobs.map((job) => (
            <Link key={job.id} href={`/jobs/${job.id}`} className="block rounded-xl border bg-card p-4 hover:bg-accent/50">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="font-medium">{job.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {jobTypeLabel(job.type)} · {formatDateTime(job.createdAt)}
                  </p>
                </div>
                <Badge tone={statusTone(job.status)}>{jobStatusLabel(job.status)}</Badge>
              </div>
              <div className="mt-3">
                <Progress value={job.progress} />
              </div>
              <p className="mt-2 text-xs text-muted-foreground">{jobListSummary(job)}</p>
            </Link>
          ))}
        </div>
      )}
      {!loading && total > 0 ? (
        <Pagination
          page={page}
          pages={pageCount}
          total={total}
          pageSize={PAGE_SIZE}
          disabled={loading}
          onPage={(next) => {
            setPage(next);
            setLoading(true);
          }}
        />
      ) : null}
    </div>
  );
}
