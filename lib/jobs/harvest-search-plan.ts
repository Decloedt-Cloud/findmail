import type { AudienceSearchPass } from "@/lib/youtube/audience";

export type HarvestSearchStep = {
  term: string;
  pass: AudienceSearchPass;
};

/**
 * How many wordings one slice searches. The budget still decides how *deeply*
 * each is walked (`HARVEST_SEARCH_DEPTH`), and `HARVEST_DRY_CALLS` ends a market
 * that has nothing new to give — so this is only a guard against a pathological
 * alias list, not a plan.
 *
 * It was three, on the reasoning that "a fourth would only dilute the depth".
 * That was true while the alias lists were short. It stopped being true the
 * moment a market had a fourth wording: `searchTerms("marketing", "FR")` returns
 * the English word after the local aliases, and the old cap dropped it — the one
 * wording that surfaces French creators who title in English. A measured slice
 * then stopped itself on three dry searches with a whole wording never queried.
 */
export const HARVEST_SEARCH_WORDINGS = 12;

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
 * term — which is why six to twelve candidates came back and the channel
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
  const pairs: HarvestSearchStep[] = [];
  for (const term of unique.slice(0, HARVEST_SEARCH_WORDINGS)) {
    for (const pass of passes) pairs.push({ term, pass });
  }
  const steps: HarvestSearchStep[] = [];
  for (let index = 0; index < calls; index += 1) {
    steps.push(pairs[Math.floor(index / HARVEST_SEARCH_DEPTH) % pairs.length]!);
  }
  return steps;
}
