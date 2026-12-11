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
  /** In band and reachable, but no upload inside the activity window. */
  stale: number;
  errors: number;
  /** Kept with a country read from its texts, because About had none. */
  countryFromContent: number;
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
    stale: count(live.stale),
    errors: count(live.errors),
    countryFromContent: count(live.countryFromContent),
  };
}

/** The funnel the run wrote when it finished: `3 kept · 41 browsed · …`. */
export function readHarvestSummary(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null;
  const summary = (raw as { summary?: unknown }).summary;
  return typeof summary === "string" && summary.trim() ? summary : null;
}
