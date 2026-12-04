/**
 * Live detail of one harvest run, stored in the job payload so the Import page
 * can explain what a run is doing. Kept free of runtime imports: the browser
 * component only needs the type.
 */

export type HarvestLive = {
  phase: "search" | "enrich" | "done";
  checked: number;
  total: number;
  kept: number;
  duplicates: number;
  outOfBand: number;
  missingCountry: number;
  noContact: number;
  errors: number;
};

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

export function readHarvestLive(raw: unknown): HarvestLive | null {
  if (!raw || typeof raw !== "object") return null;
  const row = (raw as { live?: unknown }).live;
  if (!row || typeof row !== "object") return null;
  const live = row as Record<string, unknown>;
  const phase = live.phase === "search" || live.phase === "enrich" || live.phase === "done"
    ? live.phase
    : null;
  if (!phase) return null;
  return {
    phase,
    checked: count(live.checked),
    total: count(live.total),
    kept: count(live.kept),
    duplicates: count(live.duplicates),
    outOfBand: count(live.outOfBand),
    missingCountry: count(live.missingCountry),
    noContact: count(live.noContact),
    errors: count(live.errors),
  };
}
