import type { AudienceSearchPass } from "@/lib/youtube/audience";

export type HarvestSearchStep = {
  term: string;
  pass: AudienceSearchPass;
};

/**
 * How many consecutive pages one term + sort is walked before the next one is
 * tried. Two is enough to escape the first page's repeated top channels without
 * burning the whole budget on one wording.
 */
export const HARVEST_SEARCH_DEPTH = 2;

/**
 * The calls one harvest slice spends, in order.
 *
 * Depth before breadth: page 1 of six different queries repeats the same top
 * channels, while pages 1–3 of one query reach a different set of creators. A
 * slice used to spend three flat calls — one page each, two of them on the same
 * term — which is why six to twelve candidates came back and the 40-channel
 * budget was never the limit.
 *
 * Consecutive calls with the same term and pass are consecutive pages: the
 * caller's page token is keyed by that pair.
 */
export function harvestSearchPlan(
  terms: string[],
  passes: AudienceSearchPass[],
  calls: number,
): HarvestSearchStep[] {
  const unique = [...new Set(terms.map((term) => term.trim()).filter(Boolean))];
  if (unique.length === 0 || passes.length === 0 || calls <= 0) return [];
  /* Three wordings is plenty: a fourth would only dilute the depth. */
  const pairs: HarvestSearchStep[] = [];
  for (const term of unique.slice(0, 3)) {
    for (const pass of passes) pairs.push({ term, pass });
  }
  const steps: HarvestSearchStep[] = [];
  for (let index = 0; index < calls; index += 1) {
    steps.push(pairs[Math.floor(index / HARVEST_SEARCH_DEPTH) % pairs.length]!);
  }
  return steps;
}
