"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { api } from "@/lib/client";
import type { CsvField } from "@/lib/constants";
import type { HarvestLive } from "@/lib/jobs/harvest-live";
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

type HarvestRun = {
  id: string;
  name: string;
  status: string;
  progress: number;
  checked: number;
  total: number;
  kept: number;
  duplicates: number;
  errors: number;
  message: string | null;
  startedAt: string | null;
  completedAt: string | null;
  live: HarvestLive | null;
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

function harvestTitle(run: HarvestRun): string {
  if (run.status === "RUNNING") return `${run.name} · running`;
  if (run.status === "QUEUED") return `${run.name} · queued`;
  if (run.status === "PARTIALLY_COMPLETED") return `${run.name} · paused`;
  if (run.status === "FAILED") return `${run.name} · failed`;
  if (run.status === "CANCELLED") return `${run.name} · cancelled`;
  return `${run.name} · done`;
}

function HarvestPanel({ run, paused }: { run: HarvestRun; paused: boolean }) {
  const running = !paused && (run.status === "RUNNING" || run.status === "QUEUED");
  const live = run.live;
  const kept = live?.kept ?? run.kept;
  const checked = live?.checked ?? run.checked;
  const total = live?.total ?? run.total;
  const errors = live?.errors ?? run.errors;

  return (
    <div className="space-y-3 rounded-xl border border-border px-3 py-3">
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-foreground">
            {paused && !running ? `${run.name} · paused` : harvestTitle(run)}
          </p>
          <p className="mt-0.5 line-clamp-2 break-words text-[13px] text-muted-foreground">
            {paused
              ? "Paused from the dashboard. Nothing new is searched until you resume."
              : run.message || "Searching one taxonomy slice through Invidious and storing what fits."}
          </p>
        </div>
        {running ? (
          <span className="shrink-0 rounded-md bg-foreground/10 px-2 py-0.5 text-[11px] font-medium text-foreground">
            Live
          </span>
        ) : null}
      </div>

      <div className="space-y-1.5">
        <Progress value={running ? Math.max(2, run.progress) : 100} />
        <p className="text-[12px] tabular-nums text-muted-foreground">
          {`${formatNumber(checked)}/${formatNumber(Math.max(total, 1))} checked · ${formatNumber(kept)} kept`}
          {live
            ? ` · ${formatNumber(live.noContact)} no contact · ${formatNumber(live.outOfBand)} out of band · ${formatNumber(live.missingCountry)} wrong country`
            : run.duplicates
              ? ` · ${formatNumber(run.duplicates)} already in catalog`
              : ""}
          {` · ${formatNumber(errors)} errors`}
        </p>
      </div>

      {run.completedAt && !running ? (
        <p className="text-[12px] text-muted-foreground">
          Last run {formatDateTime(run.completedAt)}
        </p>
      ) : null}
    </div>
  );
}

export function StagedImportsCard({ onPreview, pending, onPendingChange }: Props) {
  const [files, setFiles] = useState<StagedFile[] | null>(null);
  const [harvest, setHarvest] = useState<HarvestRun | null>(null);
  const [paused, setPaused] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [usingName, setUsingName] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const reload = useCallback(() => setReloadKey((key) => key + 1), []);

  useEffect(() => {
    let cancelled = false;
    api<{ files: StagedFile[]; harvest?: HarvestRun | null; paused?: boolean }>("/api/imports/staged")
      .then((result) => {
        if (cancelled) return;
        setFiles(result.files);
        setHarvest(result.harvest ?? null);
        setPaused(Boolean(result.paused));
        setLoadError(false);
      })
      .catch(() => {
        if (cancelled) return;
        setLoadError(true);
        setFiles([]);
        setHarvest(null);
      });
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  useEffect(() => {
    const running = harvest?.status === "RUNNING" || harvest?.status === "QUEUED";
    const timer = window.setInterval(() => {
      setReloadKey((key) => key + 1);
    }, running ? POLL_MS_RUNNING : POLL_MS_IDLE);
    return () => window.clearInterval(timer);
  }, [harvest?.status]);

  const empty = files && files.length === 0 && !harvest && !loadError;

  return (
    <Card>
      <CardHeader>
        <CardTitle>On the server</CardTitle>
        <CardDescription>
          {paused
            ? "The ICP harvest is paused from the dashboard, so the worker queues nothing new until you resume it. Channels already stored stay in the catalog. A CSV is only needed to import a list you already have."
            : "The ICP harvest runs continuously in the worker, one taxonomy slice at a time, and writes channels straight to the catalog — no CSV. Live progress also shows under Processing jobs. A CSV is only needed to import a list you already have."}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {files === null ? <Skeleton className="h-16 w-full" /> : null}
        {loadError ? (
          <EmptyState
            title="We couldn't list staged CSVs"
            body="Please try again."
            action={
              <Button type="button" variant="outline" onClick={reload} disabled={pending}>
                Retry
              </Button>
            }
          />
        ) : null}
        {harvest ? <HarvestPanel run={harvest} paused={paused} /> : null}
        {empty ? (
          <p className="text-sm text-muted-foreground">
            {paused ? (
              "The harvest is paused from the dashboard, so no run is queued. Resume it there to start searching."
            ) : (
              <>
                No harvest run yet. The worker queues one every 10 minutes once{" "}
                <code className="text-xs">INVIDIOUS_INSTANCE</code> is set — or run{" "}
                <code className="text-xs">npm run harvest:icp</code> on the server to start one now.
              </>
            )}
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
                      reload();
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
