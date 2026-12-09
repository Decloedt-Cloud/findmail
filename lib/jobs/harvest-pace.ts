import type { YouTubeFetch } from "@/lib/youtube/client";

/**
 * One clock for every call a harvest makes.
 *
 * A pause *per worker* is wrong as soon as the run is concurrent: eight workers
 * each sleeping 600 ms start a call every 75 ms, which is eight times the load
 * the pause was meant to cap. This paces on the *start* of a call instead, so
 * `gapMs` is a rate for the instance whatever the worker count, and a response
 * still runs in parallel with the next request.
 *
 * The gap is read from the start of the previous call, not from its answer: a
 * slow channel page does not add to the rate, it only occupies one worker.
 *
 * `gapMs` may be a function, read on every call, so a caller can slow itself
 * down while another sweep is running instead of stopping. A fixed gap is the
 * normal case and keeps its early exit.
 */
export function createCallPacer(
  fetchImpl: YouTubeFetch,
  gapMs: number | (() => number),
): YouTubeFetch {
  const fixedGap = typeof gapMs === "number" ? gapMs : null;
  if (fixedGap !== null && !(fixedGap > 0)) return fetchImpl;
  /* `fixedGap` is a const, so its narrowing survives inside the arrow; reading
     the parameter there would widen back to `number | (() => number)`. */
  const readGap: () => number = fixedGap === null ? (gapMs as () => number) : () => fixedGap;
  let nextSlot = 0;
  return async (url, init) => {
    const now = Date.now();
    const gap = Math.max(0, readGap());
    const slot = Math.max(now, nextSlot);
    nextSlot = slot + gap;
    if (slot > now) await new Promise((resolve) => setTimeout(resolve, slot - now));
    return fetchImpl(url, init);
  };
}

/**
 * How long a slice of `candidates` takes, in seconds, at a given gap.
 *
 * Each candidate costs three calls before any contact crawl: one channel
 * browse, then up to two reads of the public About tab for the declared
 * country. The figure is the floor, not the run time — the crawl of the
 * creators' own sites is added on top and is bounded by those sites, not by us.
 */
export function harvestFloorSeconds(candidates: number, gapMs: number, callsPerCandidate = 3) {
  return Math.round((Math.max(0, candidates) * Math.max(0, callsPerCandidate) * Math.max(0, gapMs)) / 1000);
}

/**
 * Candidates a run can afford in `budgetMs`, at a gap — the inverse of
 * `harvestFloorSeconds`, kept so the numbers in the README can be checked.
 */
export function candidatesInBudget(budgetMs: number, gapMs: number, callsPerCandidate = 3) {
  const perCandidate = Math.max(1, callsPerCandidate) * Math.max(1, gapMs);
  return Math.floor(budgetMs / perCandidate);
}
