/**
 * Rotation of catalog slices.
 *
 * The worker keeps asking one slice at a time — a taxonomy domain in one
 * country — and this picks the slice that waited longest. A slice never run
 * comes first. Nothing here touches the database or the network, so the sweep
 * order can be tested without Postgres or Invidious.
 *
 * Two callers read the same slices: the continuous harvest (`harvest-icp.ts`)
 * and the nightly pool (`fill-pool.ts`). The pool used to search `US` only, with
 * one fixed query, which is why every run answered with the channels it already
 * had.
 */

export type HarvestDomain = {
  id: string;
  label: string;
  query: string;
};

/**
 * Markets a slice can target. Large YouTube markets first, then Gulf, Europe
 * and North Africa. Every pair is visited before any pair is repeated.
 *
 * One list for both callers: a pool that rotated on its own list would drift
 * from the harvest and start re-reading slices the sweep already covers.
 */
export const SLICE_COUNTRIES = [
  "FR",
  "DE",
  "GB",
  "ES",
  "IT",
  "NL",
  "BE",
  "PT",
  "PL",
  "SE",
  "US",
  "CA",
  "MA",
  "AE",
] as const;

export type SliceCountry = (typeof SLICE_COUNTRIES)[number];

export type HarvestTarget = {
  domain: HarvestDomain;
  country: string;
};

/** One past run: which slice it read, and when it started. */
export type HarvestHistoryEntry = {
  domainId: string | null;
  country: string | null;
  at: number;
};

export function harvestSliceKey(domainId: string, country: string) {
  return `${domainId}|${country}`;
}

/**
 * One slice named by hand, for a measurement run.
 *
 * The rotation is deliberately slow — 59 domains × 14 markets means a niche comes
 * back around every couple of weeks, which is too long to check a change to the
 * wording. Naming the pair skips the wait without touching the rotation: the run
 * is recorded like any other, so the pair moves to the back as usual.
 *
 * Returns null for a domain or market the catalogue does not have, so the caller
 * prints the reason instead of queueing a slice that would search nothing.
 */
export function namedHarvestSlice(input: {
  domains: readonly HarvestDomain[];
  countries: readonly string[];
  domainId: string;
  country: string;
}): HarvestTarget | null {
  const domain = input.domains.find((entry) => entry.id === input.domainId.trim());
  if (!domain) return null;
  const country = input.country.trim().toUpperCase();
  if (!input.countries.some((code) => code.toUpperCase() === country)) return null;
  return { domain, country };
}

/**
 * Breadth first: every domain × country pair is read once before any pair is
 * read again, then the oldest one is reused. Ties keep catalogue order, so a
 * fresh install always starts on the first domain of the first country.
 */
export function selectHarvestTarget(input: {
  domains: readonly HarvestDomain[];
  countries: readonly string[];
  history: readonly HarvestHistoryEntry[];
}): HarvestTarget | null {
  if (input.domains.length === 0 || input.countries.length === 0) return null;

  const lastAt = new Map<string, number>();
  for (const entry of input.history) {
    if (!entry.domainId || !entry.country) continue;
    const key = harvestSliceKey(entry.domainId, entry.country);
    const seen = lastAt.get(key) ?? 0;
    if (entry.at > seen) lastAt.set(key, entry.at);
  }

  let best: { target: HarvestTarget; at: number } | null = null;
  for (const domain of input.domains) {
    for (const country of input.countries) {
      const at = lastAt.get(harvestSliceKey(domain.id, country)) ?? 0;
      if (!best || at < best.at) best = { target: { domain, country }, at };
    }
  }
  return best?.target ?? null;
}
