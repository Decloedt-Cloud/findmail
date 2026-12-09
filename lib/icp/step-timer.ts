/**
 * Where a match run actually spends its time.
 *
 * The run has one budget but seven steps, and each step has its own timeout. When
 * the p90 is minutes, the total alone does not say which step is responsible — the
 * queue, the YouTube search, the domain gate, or the enrichment after it.
 *
 * Each `lap` logs how long the step that just finished took, plus its offset from
 * the start of the run. Read together, the lines rebuild the timeline.
 */
import { logger } from "@/lib/logger";

export type StepTimer = {
  /** Closes the step that just finished. `ms` is that step alone. */
  lap: (step: string, extra?: Record<string, unknown>) => void;
  /** One line for the whole run, emitted when it completes. */
  done: (extra?: Record<string, unknown>) => void;
};

export function createStepTimer(brandIcpId: string): StepTimer {
  const startedAt = Date.now();
  let last = startedAt;
  return {
    lap(step, extra = {}) {
      const now = Date.now();
      logger.info("icp step", { brandIcpId, step, ms: now - last, at: now - startedAt, ...extra });
      last = now;
    },
    done(extra = {}) {
      logger.info("icp run total", { brandIcpId, ms: Date.now() - startedAt, ...extra });
    },
  };
}
