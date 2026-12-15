/**
 * One clock for the whole match run.
 *
 * The per-step budgets were each sized on their own: 25 s for the query writer,
 * 90 s for the live search, 30 s + 3 s per channel for the reads. They add up,
 * and two passes in between had no clock at all, so a niche the catalog cannot
 * fill could spend minutes before the advertiser saw anything.
 *
 * This is the ceiling for all of it. Reaching it is not an error: the run stops
 * starting work and finishes with what it has. A clock that threw would fail the
 * job and throw away the channels it had already read.
 */
const DEFAULT_MATCH_BUDGET_MS = 3 * 60 * 1000;
const MIN_MATCH_BUDGET_MS = 30 * 1000;
/** Generous on purpose: a run longer than this is a bug, not a slow search. */
const MAX_MATCH_BUDGET_MS = 15 * 60 * 1000;

export function matchBudgetMs() {
  const raw = Number(process.env.ICP_MATCH_BUDGET_MS);
  if (Number.isFinite(raw) && raw >= MIN_MATCH_BUDGET_MS) {
    return Math.min(raw, MAX_MATCH_BUDGET_MS);
  }
  return DEFAULT_MATCH_BUDGET_MS;
}

export type MatchClock = {
  /** The instant the run must stop starting work. */
  at: number;
  /** How long the run was allowed, for the final note. */
  budgetMs: number;
  /** True once nothing is left. */
  spent: () => boolean;
};

export function startMatchClock(): MatchClock {
  const budgetMs = matchBudgetMs();
  const at = Date.now() + budgetMs;
  return { at, budgetMs, spent: () => Date.now() >= at };
}

/** The deadline a loop should honour: its own step budget, capped by the run's. */
export function earlierDeadline(stepDeadline: number, runDeadline?: number) {
  return runDeadline == null ? stepDeadline : Math.min(stepDeadline, runDeadline);
}

/** "3 min" — the budget as a reader would say it. */
export function budgetLabel(budgetMs: number) {
  const minutes = Math.round(budgetMs / 60_000);
  if (minutes >= 1) return `${minutes} min`;
  return `${Math.round(budgetMs / 1000)} s`;
}

/** Estimated wall time to read one live channel (uploads, stats, language). */
export const LIVE_CANDIDATE_READ_MS = 3_000;
/** The domain gate keeps a fraction of live channels, so read a pool above the matched target. */
export const LIVE_GATE_CANDIDATE_MULTIPLIER = 3;

/**
 * How many read survivors the live search should hand to the domain gate for
 * `remaining` matched channels. Never lower than `remaining`, bounded by the
 * run clock: extra candidates are only read when there is time to read them.
 */
export function liveGateCandidateTarget(remaining: number, deadlineAt?: number, now = Date.now()) {
  if (remaining <= 0) return 0;
  const wanted = remaining * LIVE_GATE_CANDIDATE_MULTIPLIER;
  if (deadlineAt == null) return wanted;
  const affordable = Math.floor(Math.max(0, deadlineAt - now) / LIVE_CANDIDATE_READ_MS);
  return Math.min(wanted, Math.max(remaining, affordable));
}
