"use client";

import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/client";
import { formatDateTime, formatNumber } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress, Skeleton } from "@/components/ui/feedback";
import { HfIngestTargetField } from "@/components/dashboard/hf-ingest-target-field";

type ActiveRun = {
  id: string;
  name: string;
  status: string;
  progress: number;
  phase: "sample" | "enrich" | "done" | null;
  checked: number;
  total: number;
  kept: number;
};

type LastRun = {
  id: string;
  name: string;
  status: string;
  checked: number;
  kept: number;
  errors: number;
  completedAt: string | null;
  /** The counters, then " — " and the wall the run hit, when there was one. */
  summary: string | null;
};

type State = {
  available: boolean;
  source: "invidious" | "youtube" | null;
  schedule: { enabled: boolean; cron: string | null };
  target: number;
  maxTarget: number;
  /** Floor cost of one channel at the worker's pacing, in milliseconds. */
  msPerChannel: number;
  blockedReason: string | null;
  activeRun: ActiveRun | null;
  lastRun: LastRun | null;
  canControl: boolean;
};

/**
 * The reason a run ended, without the counters the line above already prints.
 *
 * A completed run's summary is just the counters, so this returns null and the
 * card stays quiet. A stopped run appends " — stopped: …" / " — yielded: …";
 * only that tail is new information. When there is no tail, the summary is a
 * sentence of its own (a yield during sampling, a cancellation, an error), so it
 * is shown as is.
 */
function stopReasonText(run: LastRun): string | null {
  if (!run.summary) return null;
  const at = run.summary.indexOf(" — ");
  if (at !== -1) return run.summary.slice(at + 3);
  return run.status === "COMPLETED" ? null : run.summary;
}

const POLL_MS_RUNNING = 5_000;
const POLL_MS_IDLE = 20_000;

const SOURCE_LABEL: Record<"invidious" | "youtube", string> = {
  invidious: "Invidious",
  youtube: "the YouTube Data API",
};

/**
 * One line that says *what* the numbers count. During sampling nothing is
 * stored yet, so "0 kept" alone reads like a failure instead of a phase.
 */
function runStatusLine(run: ActiveRun): string {
  const checked = formatNumber(run.checked);
  const total = formatNumber(Math.max(run.total, 1));
  if (run.phase === "sample") {
    return `Collecting ids from the dataset · ${checked}/${total} · nothing stored until browsing starts`;
  }
  if (run.phase === "enrich") {
    return `Browsing channels · ${checked}/${total} · ${formatNumber(run.kept)} kept`;
  }
  return `${checked}/${total} candidates · ${formatNumber(run.kept)} kept`;
}

export function HfIngestCard() {
  const [state, setState] = useState<State | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const reload = useCallback(() => setReloadKey((key) => key + 1), []);

  /* Whether a run is in flight, as a boolean: the run object is new on every
     poll, and keying the timer on it tore the interval down and restarted it
     each time instead of ticking every 5s. */
  const running = Boolean(state?.activeRun);

  useEffect(() => {
    let cancelled = false;
    api<State>("/api/hf-ingest")
      .then((result) => {
        if (cancelled) return;
        setState(result);
        setLoadError(null);
      })
      .catch(() => {
        if (cancelled) return;
        setLoadError("We couldn't read the Hugging Face ingest state. Please try again.");
      });
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  useEffect(() => {
    const timer = window.setInterval(
      () => setReloadKey((key) => key + 1),
      running ? POLL_MS_RUNNING : POLL_MS_IDLE,
    );
    return () => window.clearInterval(timer);
  }, [running]);

  const run = async (action: "start" | "cancel") => {
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const result = await api<{ state: State; queuedJobId?: string | null }>("/api/hf-ingest", {
        method: "POST",
        body: JSON.stringify({ action }),
      });
      setState((current) => ({ ...result.state, canControl: current?.canControl ?? true }));
      if (action === "start") {
        /* A start that queued nothing used to look identical to a start that
           worked. Say which one happened, beside the button. */
        if (result.queuedJobId) setNotice("A run is queued. It starts as soon as the worker is free.");
        else setNotice(result.state.blockedReason ?? "The run could not start. Please try again in a moment.");
      }
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : "We couldn't change the Hugging Face ingest. Please try again.",
      );
      reload();
    } finally {
      setBusy(false);
    }
  };

  /** Persist the size of the next run; the field owns its draft and its error. */
  const saveTarget = async (target: number) => {
    const result = await api<{ state: State }>("/api/hf-ingest", {
      method: "POST",
      body: JSON.stringify({ action: "save-target", target }),
    });
    setState((current) => ({ ...result.state, canControl: current?.canControl ?? true }));
  };

  if (loadError) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Hugging Face ingest</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-muted-foreground">{loadError}</p>
          <Button type="button" variant="outline" onClick={reload} disabled={busy}>
            Retry
          </Button>
        </CardContent>
      </Card>
    );
  }

  if (!state) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Hugging Face ingest</CardTitle>
        </CardHeader>
        <CardContent>
          <Skeleton className="h-20 w-full" />
        </CardContent>
      </Card>
    );
  }

  const tone = running ? "blue" : "muted";
  const label = running ? (state.activeRun?.status === "QUEUED" ? "Queued" : "Running") : "Waiting";
  const lastReason = state.lastRun ? stopReasonText(state.lastRun) : null;

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <CardTitle>Hugging Face ingest</CardTitle>
            <CardDescription className="mt-1">
              Samples a public dataset of YouTube channels, keeps those that fit the catalog, and writes them through
              the harvest&rsquo;s own writer — contact first, then ICP, domain and match criteria.
            </CardDescription>
          </div>
          <Badge tone={tone}>{label}</Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {!state.available ? (
          <p className="text-sm text-muted-foreground">
            No catalog source is configured, so the ingest cannot run. Set{" "}
            <code className="text-xs">INVIDIOUS_INSTANCE</code> or{" "}
            <code className="text-xs">YOUTUBE_API_KEY</code> on the server and restart the worker.
          </p>
        ) : (
          <p className="text-[13px] text-muted-foreground">
            Reads channels through {state.source ? SOURCE_LABEL[state.source] : "the catalog source"}.
            {state.schedule.enabled
              ? " The worker repeats the run on a schedule. A run slows down while the harvest reads the same instance, and never stops for a Discover search or an ICP match."
              : " Scheduled runs are off (HF_INGEST_CRON); start one here or with npm run ingest:hf."}
          </p>
        )}

        {state.activeRun ? (
          <div className="space-y-2 rounded-xl border border-border px-3 py-3">
            <p className="truncate text-sm font-medium text-foreground">{state.activeRun.name}</p>
            <Progress value={Math.max(2, state.activeRun.progress)} />
            <p className="text-[13px] tabular-nums text-muted-foreground">{runStatusLine(state.activeRun)}</p>
          </div>
        ) : null}

        {!state.available ? null : (
          <p className="text-[13px] text-muted-foreground">
            {state.activeRun
              ? "Cancelling stops the run in flight and keeps the channels already stored."
              : state.blockedReason ??
                (state.schedule.enabled
                  ? `The next slice starts on the schedule (cron ${state.schedule.cron}).`
                  : "Start a run when you want to top up the catalog from the dataset.")}
          </p>
        )}

        {state.lastRun?.completedAt ? (
          <div className="space-y-1">
            <p className="text-[13px] text-muted-foreground">
              {`Last run ${formatDateTime(state.lastRun.completedAt)} · ${formatNumber(state.lastRun.kept)} kept / ${formatNumber(state.lastRun.checked)} browsed`}
              {state.lastRun.status === "PARTIALLY_COMPLETED" ? " · stopped early" : ""}
              {state.lastRun.status === "FAILED" ? " · failed" : ""}
            </p>
            {/* "stopped early" alone says nothing: the run always writes which
                wall it hit, and that is the line the operator needs. */}
            {lastReason ? <p className="text-[13px] text-muted-foreground">{lastReason}</p> : null}
          </div>
        ) : null}

        {actionError ? <p className="text-[13px] text-destructive">{actionError}</p> : null}
        {notice ? <p className="text-[13px] text-muted-foreground">{notice}</p> : null}

        {state.available && state.canControl ? (
          <HfIngestTargetField
            value={state.target}
            max={state.maxTarget}
            msPerChannel={state.msPerChannel}
            onSave={saveTarget}
          />
        ) : null}

        {!state.available ? null : state.canControl ? (
          <div className="flex flex-wrap items-center gap-2">
            {state.activeRun ? (
              <Button type="button" variant="outline" disabled={busy} onClick={() => run("cancel")}>
                {busy ? "Cancelling…" : "Cancel run"}
              </Button>
            ) : (
              <Button type="button" disabled={busy} onClick={() => run("start")}>
                {busy ? "Starting…" : "Start a run now"}
              </Button>
            )}
          </div>
        ) : (
          <p className="text-[13px] text-muted-foreground">
            Only an administrator can start or cancel the ingest.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
