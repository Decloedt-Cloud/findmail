/**
 * A deadline that reaches inside a read, not just around it.
 *
 * Every read loop used to check its clock only *between* channels, and one
 * channel is not one request: a channel read is a listing, an uploads page, a
 * video batch and a comment call, each paced and each allowed a 15 s timeout of
 * its own. Checked between rows, a 45 s budget that starts its last channel at
 * 44 s runs until that channel ends. Production showed the catalog step at
 * 64.9 s against a 45 s budget — the overrun was exactly the last read it had
 * already committed to.
 *
 * So the client carries the deadline of the phase it is serving:
 *  - a request is refused once the deadline has passed (`ReadBudgetExhausted`);
 *  - a request already in flight is aborted at the deadline instead of at its own
 *    timeout.
 *
 * Callers catch `ReadBudgetExhausted`, keep what they read and report the rest as
 * unread — the same contract as the per-row check they already had, extended to
 * the row that was in progress.
 */
export class ReadBudgetExhausted extends Error {
  constructor(readonly deadlineAt: number) {
    super(`read budget spent at ${new Date(deadlineAt).toISOString()}`);
    this.name = "ReadBudgetExhausted";
  }
}

/** Milliseconds to an instant, or null for "no step budget". */
export type ReadDeadline = number | null;

/** Milliseconds left, `Infinity` when no deadline was set. */
export function remainingMs(deadlineAt: ReadDeadline): number {
  return deadlineAt == null ? Number.POSITIVE_INFINITY : Math.max(0, deadlineAt - Date.now());
}

/** Refuses to start a request past the deadline. */
export function assertWithinDeadline(deadlineAt: ReadDeadline): void {
  if (deadlineAt != null && Date.now() >= deadlineAt) throw new ReadBudgetExhausted(deadlineAt);
}

/**
 * The signal one request should carry: the caller's own timeout, capped by what
 * is left of the phase.
 *
 * The floor of 1 ms matters: `AbortSignal.timeout(0)` fires on the next tick and
 * turns a request with 3 ms left into an instant socket failure, which reads as
 * a network error in every caller's catch.
 */
export function deadlineSignal(
  deadlineAt: ReadDeadline,
  limitMs: number,
  own?: AbortSignal,
): AbortSignal {
  const limit = Math.max(1, Math.min(limitMs, remainingMs(deadlineAt)));
  const timeout = AbortSignal.timeout(limit);
  return own ? AbortSignal.any([own, timeout]) : timeout;
}
