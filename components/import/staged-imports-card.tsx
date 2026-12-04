"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { api } from "@/lib/client";
import type { CsvField } from "@/lib/constants";
import type { IcpBuildProgress } from "@/lib/imports/icp-build-progress-types";
import { formatDateTime, formatNumber } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState, Progress, Skeleton } from "@/components/ui/feedback";

type StagedFile = {
  name: string;
  sizeBytes: number;
  modifiedAt: string;
};

export type StagedCreatorPreview = {
  kind?: "creators";
  token: string;
  fileName: string;
  headers: string[];
  mapping: Record<string, CsvField>;
  preview: string[][];
  rowCount: number;
  staged?: boolean;
};

type Props = {
  onPreview: (preview: StagedCreatorPreview) => void;
  pending: boolean;
  onPendingChange: (pending: boolean) => void;
};

const POLL_MS_RUNNING = 2000;
const POLL_MS_IDLE = 15_000;

function formatBytes(value: number) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function buildTitle(build: IcpBuildProgress): string {
  if (build.status === "running") {
    if (build.phase === "search") return "ICP CSV build · searching";
    if (build.phase === "enrich") return "ICP CSV build · enriching";
    if (build.phase === "write") return "ICP CSV build · writing";
    if (build.phase === "queue") return "ICP CSV build · queueing import";
    return "ICP CSV build · running";
  }
  if (build.status === "queued") return "ICP CSV build · import queued";
  if (build.status === "ready") return "ICP CSV build · ready to preview";
  if (build.status === "empty") return "ICP CSV build · no ICP-band rows";
  return "ICP CSV build · failed";
}

function buildPercent(build: IcpBuildProgress): number {
  if (build.phase === "search" && build.search && build.search.queriesTotal > 0) {
    return Math.min(100, Math.round((build.search.queriesDone / build.search.queriesTotal) * 45));
  }
  if (build.enrich) return Math.min(100, Math.max(0, build.enrich.pct));
  if (build.status !== "running") return 100;
  return 0;
}

function IcpBuildPanel({ build }: { build: IcpBuildProgress }) {
  const pct = buildPercent(build);
  const running = build.status === "running";

  return (
    <div className="space-y-3 rounded-xl border border-border px-3 py-3">
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground">{buildTitle(build)}</p>
          <p className="mt-0.5 break-words text-[13px] text-muted-foreground">
            {build.message || build.source}
          </p>
        </div>
        {running ? (
          <span className="shrink-0 rounded-md bg-foreground/10 px-2 py-0.5 text-[11px] font-medium text-foreground">
            Live
          </span>
        ) : null}
      </div>

      {running || build.enrich || build.search ? (
        <div className="space-y-1.5">
          <Progress value={running ? pct : 100} />
          <p className="text-[12px] tabular-nums text-muted-foreground">
            {build.phase === "search" && build.search
              ? `Queries ${formatNumber(build.search.queriesDone)}/${formatNumber(build.search.queriesTotal)} · ${formatNumber(build.search.candidates)} candidates`
              : build.enrich
                ? `${formatNumber(build.enrich.done)}/${formatNumber(build.enrich.total)} enriched · ${formatNumber(build.enrich.inCsv)} in CSV · ${formatNumber(build.enrich.outOfBand)} out of band · ${formatNumber(build.enrich.missingCountry ?? 0)} no country · ${formatNumber(build.enrich.noContact ?? 0)} no contact · ${formatNumber(build.enrich.errors)} errors`
                : build.source}
          </p>
        </div>
      ) : null}

      {build.status === "queued" && build.queued ? (
        <p className="text-[13px] text-muted-foreground">
          Job {build.queued.processingJobId.slice(0, 8)}… · {formatNumber(build.queued.rowCount)} rows — watch Processing
          jobs.
        </p>
      ) : null}
    </div>
  );
}

export function StagedImportsCard({ onPreview, pending, onPendingChange }: Props) {
  const [files, setFiles] = useState<StagedFile[] | null>(null);
  const [build, setBuild] = useState<IcpBuildProgress | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [usingName, setUsingName] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoadError(false);
    try {
      const result = await api<{ files: StagedFile[]; build?: IcpBuildProgress | null }>("/api/imports/staged");
      setFiles(result.files);
      setBuild(result.build ?? null);
    } catch {
      setLoadError(true);
      setFiles([]);
      setBuild(null);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const running = build?.status === "running";
    const timer = window.setInterval(() => {
      void load();
    }, running ? POLL_MS_RUNNING : POLL_MS_IDLE);
    return () => window.clearInterval(timer);
  }, [build?.status, load]);

  const empty = files && files.length === 0 && !build && !loadError;

  return (
    <Card>
      <CardHeader>
        <CardTitle>On the server</CardTitle>
        <CardDescription>
          The ICP CSV build is a Processing job (Cancel there). Live progress also shows here. After a successful run
          it queues an import and removes the CSV. Files left below are from{" "}
          <code className="text-xs">--no-import</code> or a failed queue — Preview then Import.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {files === null ? <Skeleton className="h-16 w-full" /> : null}
        {loadError ? (
          <EmptyState
            title="We couldn't list staged CSVs"
            body="Please try again."
            action={
              <Button type="button" variant="outline" onClick={() => void load()} disabled={pending}>
                Retry
              </Button>
            }
          />
        ) : null}
        {build ? <IcpBuildPanel build={build} /> : null}
        {empty ? (
          <p className="text-sm text-muted-foreground">
            No staged file yet. When the hourly cron runs, progress appears here — or run{" "}
            <code className="text-xs">npm run csv:icp-import -- --source invidious</code> on the server.
          </p>
        ) : null}
        {files && files.length > 0 ? (
          <ul className="divide-y rounded-xl border border-border">
            {files.map((file) => (
              <li key={file.name} className="flex flex-wrap items-center justify-between gap-3 px-3 py-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground">{file.name}</p>
                  <p className="text-[13px] text-muted-foreground">
                    {formatBytes(file.sizeBytes)} · {formatDateTime(file.modifiedAt)}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  disabled={pending}
                  onClick={async () => {
                    onPendingChange(true);
                    setUsingName(file.name);
                    try {
                      const result = await api<StagedCreatorPreview>("/api/imports/staged", {
                        method: "POST",
                        body: JSON.stringify({ fileName: file.name }),
                      });
                      onPreview(result);
                      toast.success(`Previewing ${formatNumber(result.rowCount)} rows`);
                    } catch (error) {
                      toast.error(error instanceof Error ? error.message : "We couldn't open that CSV. Please try again.");
                      void load();
                    } finally {
                      setUsingName(null);
                      onPendingChange(false);
                    }
                  }}
                >
                  {usingName === file.name ? "Opening…" : "Preview"}
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
      </CardContent>
    </Card>
  );
}
