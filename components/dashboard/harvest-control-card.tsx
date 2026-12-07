"use client";

import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/client";
import { formatDateTime, formatNumber } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress, Skeleton } from "@/components/ui/feedback";

type ActiveRun = {
  id: string;
  name: string;
  status: string;
  progress: number;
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
};

type State = {
  paused: boolean;
  available: boolean;
  cooldownUntil: string | null;
  blockedReason: string | null;
  activeRun: ActiveRun | null;
  lastRun: LastRun | null;
  canControl: boolean;
};

const POLL_MS_RUNNING = 5_000;
const POLL_MS_IDLE = 20_000;

export function HarvestControlCard() {
  const [state, setState] = useState<State | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmingCooldown, setConfirmingCooldown] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  const reload = useCallback(() => setReloadKey((key) => key + 1), []);

  useEffect(() => {
    let cancelled = false;
    api<State>("/api/harvest")
      .then((result) => {
        if (cancelled) return;
        setState(result);
        setLoadError(null);
      })
      .catch(() => {
        if (cancelled) return;
        setLoadError("We couldn't read the harvest state. Please try again.");
      });
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  useEffect(() => {
    const timer = window.setInterval(
      () => setReloadKey((key) => key + 1),
      state?.activeRun ? POLL_MS_RUNNING : POLL_MS_IDLE,
    );
    return () => window.clearInterval(timer);
  }, [state?.activeRun]);

  const run = async (action: "start" | "pause" | "resume" | "clear-cooldown") => {
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const result = await api<{ state: State; queuedJobId?: string | null }>("/api/harvest", {
        method: "POST",
        body: JSON.stringify({ action }),
      });
      setState((current) => ({ ...result.state, canControl: current?.canControl ?? true }));
      /* A start that queued nothing used to look identical to a start that
         worked. Say which one happened, beside the button. */
      if (action !== "pause") {
        if (result.queuedJobId) setNotice("A slice is queued. It starts as soon as the worker is free.");
        else setNotice(result.state.blockedReason ?? "The run could not start. Please try again in a moment.");
      }
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "We couldn't change the harvest. Please try again.");
      reload();
    } finally {
      setBusy(false);
      setConfirmingCooldown(false);
    }
  };

  if (loadError) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>ICP harvest</CardTitle>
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
          <CardTitle>ICP harvest</CardTitle>
        </CardHeader>
        <CardContent>
          <Skeleton className="h-20 w-full" />
        </CardContent>
      </Card>
    );
  }

  const running = Boolean(state.activeRun);
  const tone = state.paused ? "amber" : running ? "blue" : "muted";
  const label = state.paused ? "Paused" : running ? (state.activeRun?.status === "QUEUED" ? "Queued" : "Running") : "Waiting";
  const total = Math.max(state.activeRun?.total ?? 1, 1);

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <CardTitle>ICP harvest</CardTitle>
            <CardDescription className="mt-1">
              The worker searches one taxonomy slice at a time through Invidious and writes the channels that fit
              straight to the catalog — no CSV.
            </CardDescription>
          </div>
          <Badge tone={tone}>{label}</Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {!state.available ? (
          <p className="text-sm text-muted-foreground">
            Invidious is not configured, so the harvest cannot run. Set{" "}
            <code className="text-xs">INVIDIOUS_INSTANCE</code> on the server and restart the worker.
          </p>
        ) : null}

        {state.activeRun ? (
          <div className="space-y-2 rounded-xl border border-border px-3 py-3">
            <p className="truncate text-sm font-medium text-foreground">{state.activeRun.name}</p>
            <Progress value={Math.max(2, state.activeRun.progress)} />
            <p className="text-[13px] tabular-nums text-muted-foreground">
              {`${formatNumber(state.activeRun.checked)}/${formatNumber(total)} checked · ${formatNumber(state.activeRun.kept)} kept`}
            </p>
          </div>
        ) : null}

        {!state.available ? null : (
          <p className="text-[13px] text-muted-foreground">
            {state.paused
              ? "The sweep is stopped. Channels already stored stay in the catalog."
              : state.activeRun
                ? "Pausing stops the run in flight and holds the next slice."
                : state.blockedReason ?? "The next slice starts at the next free worker tick, every 30 minutes."}
          </p>
        )}

        {state.lastRun?.completedAt ? (
          <p className="text-[13px] text-muted-foreground">
            {`Last run ${formatDateTime(state.lastRun.completedAt)} · ${formatNumber(state.lastRun.kept)} kept / ${formatNumber(state.lastRun.checked)} checked`}
            {state.lastRun.status === "PARTIALLY_COMPLETED" ? " · stopped early" : ""}
            {state.lastRun.status === "FAILED" ? " · failed" : ""}
          </p>
        ) : null}

        {actionError ? <p className="text-[13px] text-destructive">{actionError}</p> : null}
        {notice ? <p className="text-[13px] text-muted-foreground">{notice}</p> : null}

        {/* The cooldown is not an error, it is a hold. An operator who has just
            checked the instance can lift it, but only on purpose. */}
        {state.cooldownUntil && !state.paused && !state.activeRun ? (
          <div className="rounded-lg border border-border px-3 py-2.5">
            <p className="text-[13px] text-muted-foreground">
              Invidious asked us to slow down. The sweep resumes on its own when the hold ends.
            </p>
            {confirmingCooldown ? (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <span className="text-[13px] font-medium text-foreground">Clear the hold and start a slice now?</span>
                <Button type="button" size="sm" disabled={busy} onClick={() => run("clear-cooldown")}>
                  {busy ? "Starting…" : "Clear and start"}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setConfirmingCooldown(false)}
                >
                  Cancel
                </Button>
              </div>
            ) : (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="mt-2"
                disabled={busy}
                onClick={() => setConfirmingCooldown(true)}
              >
                Clear the hold
              </Button>
            )}
          </div>
        ) : null}

        {!state.available ? null : state.canControl ? (
          <div className="flex flex-wrap items-center gap-2">
            {state.paused ? (
              <Button type="button" disabled={busy} onClick={() => run("resume")}>
                {busy ? "Resuming…" : "Resume harvest"}
              </Button>
            ) : state.activeRun ? (
              <Button type="button" variant="outline" disabled={busy} onClick={() => run("pause")}>
                {busy ? "Pausing…" : "Pause harvest"}
              </Button>
            ) : (
              <>
                <Button type="button" variant="outline" disabled={busy} onClick={() => run("start")}>
                  {busy ? "Starting…" : "Start a run now"}
                </Button>
                <Button type="button" variant="ghost" disabled={busy} onClick={() => run("pause")}>
                  Pause harvest
                </Button>
              </>
            )}
          </div>
        ) : (
          <p className="text-[13px] text-muted-foreground">
            Only an administrator can pause or start the harvest.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
