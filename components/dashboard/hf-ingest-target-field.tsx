"use client";

import { useEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";

type Props = {
  /** The saved size of the next run. */
  value: number;
  /** Largest value the API accepts. */
  max: number;
  /** Floor cost of one channel at this install's pacing, in milliseconds. */
  msPerChannel: number;
  /** Persist the value. Reject to keep the field open with an error. */
  onSave: (target: number) => Promise<void>;
};

/** "about 40 min", "about 3 h 20", from a floor cost per channel. */
function estimateLabel(target: number, msPerChannel: number) {
  if (!Number.isFinite(target) || target < 1 || !Number.isFinite(msPerChannel) || msPerChannel <= 0) return null;
  const minutes = Math.max(1, Math.round((target * msPerChannel) / 60_000));
  if (minutes < 60) return `about ${minutes} min of catalog calls`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return `about ${hours} h${rest > 0 ? ` ${rest}` : ""} of catalog calls`;
}

/**
 * The one place the size of a run is decided. It owns its own draft so the card
 * keeps only the saved value, and it hides Save until the number really
 * changed — a permanent button would imply the field is always dirty.
 */
export function HfIngestTargetField({ value, max, msPerChannel, onSave }: Props) {
  /* The draft is keyed on the saved value it started from, so a refresh that
     brings a new saved number discards a stale edit instead of fighting it —
     no effect, no cascading render. */
  const [editing, setEditing] = useState<{ base: number; draft: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const timer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const draft = editing?.base === value ? editing.draft : String(value);

  const parsed = Number(draft);
  const valid = Number.isInteger(parsed) && parsed >= 1 && parsed <= max;
  const dirty = draft.trim() !== String(value);
  const canSave = dirty && valid && !saving;
  const estimate = valid ? estimateLabel(parsed, msPerChannel) : null;

  const save = async () => {
    if (saving) return;
    if (!valid) {
      /* One focus target: the field, not a toast. The message stays until the
         number is corrected. */
      setError(`Enter a whole number between 1 and ${max.toLocaleString()}.`);
      inputRef.current?.focus();
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSave(parsed);
      setSaved(true);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setSaved(false), 2_000);
    } catch (reason) {
      setError(
        reason instanceof Error && reason.message
          ? reason.message
          : "We couldn't save the channel count. Please try again.",
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="rounded-xl border border-border px-3 py-3">
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-0">
          <Label htmlFor="hf-ingest-target" className="text-[13px] font-medium">
            Channels per run
          </Label>
          <Input
            id="hf-ingest-target"
            ref={inputRef}
            type="number"
            inputMode="numeric"
            min={1}
            max={max}
            step={1}
            value={draft}
            disabled={saving}
            aria-invalid={error ? true : undefined}
            data-valid={dirty && valid ? "true" : undefined}
            className="mt-1 w-32"
            onChange={(event) => {
              setEditing({ base: value, draft: event.target.value });
              setError(null);
              setSaved(false);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") void save();
            }}
          />
        </div>
        {dirty || saving ? (
          <Button type="button" size="sm" disabled={!canSave} onClick={() => void save()}>
            {saving ? "Saving…" : "Save"}
          </Button>
        ) : null}
        {saved ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-xs text-emerald-700">
            <Check className="h-3 w-3" /> Saved
          </span>
        ) : null}
      </div>
      <p className="mt-2 text-[13px] text-muted-foreground">
        The next run — started here or by the schedule — asks for this many channels. It stops early when it has
        browsed them all, so a small number is a short top-up.
      </p>
      {estimate ? (
        <p className="mt-1 text-[13px] text-muted-foreground">
          {estimate}, plus the time spent reading the creators&apos; own sites.
        </p>
      ) : null}
      {!valid && draft.trim() !== "" ? (
        <p className="mt-1 text-[13px] text-muted-foreground">Up to {max.toLocaleString()} channels.</p>
      ) : null}
      {error ? <p className="mt-1 text-[13px] text-destructive">{error}</p> : null}
    </div>
  );
}
