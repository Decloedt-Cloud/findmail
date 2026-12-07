/**
 * When the worker repeats the Hugging Face ingest.
 *
 * Pure: the environment is passed in, so the default and the `off` switch are
 * tested without a worker, a queue or a database.
 */

/**
 * Every hour, on the hour. Each tick resumes where the previous run's budget
 * stopped — the channels already stored are skipped for free — so small frequent
 * slices move the catalog better than four large ones spaced six hours apart. A
 * tick that lands during a run is skipped, not queued
 * (`hfIngestSweepBlockedReason`), and the `HF_INGEST_MIN_GAP_MS` floor keeps a
 * worker restart from firing a second slice right behind the one that finished.
 */
export const HF_INGEST_DEFAULT_CRON = "0 * * * *";

/**
 * The cron the scheduler registers, or null when the sweep is off.
 *
 * An unset or blank value means the default, not "off": the sweep is what fills
 * the catalog on a fresh install, and a typo in `.env` should not silently stop
 * it. `off` / `false` / `none` / `disabled` turn it off explicitly.
 */
export function hfIngestCron(raw: string | undefined = process.env.HF_INGEST_CRON): string | null {
  const value = raw?.trim();
  if (value === undefined || value === "") return HF_INGEST_DEFAULT_CRON;
  if (/^(off|false|none|disabled)$/i.test(value)) return null;
  return value;
}
