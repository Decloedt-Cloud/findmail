"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { api } from "@/lib/client";
import type { CsvField } from "@/lib/constants";
import { formatDateTime, formatNumber } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState, Skeleton } from "@/components/ui/feedback";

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

function formatBytes(value: number) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

export function StagedImportsCard({ onPreview, pending, onPendingChange }: Props) {
  const [files, setFiles] = useState<StagedFile[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [usingName, setUsingName] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoadError(false);
    try {
      const result = await api<{ files: StagedFile[] }>("/api/imports/staged");
      setFiles(result.files);
    } catch {
      setLoadError(true);
      setFiles([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <Card>
      <CardHeader>
        <CardTitle>On the server</CardTitle>
        <CardDescription>
          Hourly cron usually builds and imports automatically. Files left here are from a manual{" "}
          <code className="text-xs">--no-import</code> run (or a failed queue). Preview and import — the file is
          removed when the job finishes.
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
        {files && files.length === 0 && !loadError ? (
          <p className="text-sm text-muted-foreground">
            No staged file yet. The hourly cron will refresh it, or run{" "}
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
