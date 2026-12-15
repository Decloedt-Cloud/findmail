/**
 * How big a run is allowed to be, and how long it may take.
 *
 * The channel count the operator asks for used to be capped at the *run time*
 * (1000 channels ≈ 45 minutes at the harvest's pacing), which made the ceiling
 * look like a limit of the dataset. It is not: the dataset holds millions of
 * rows and the id sampling is cheap. What a run really costs is catalog calls —
 * about three per candidate, paced globally — so the honest cap is a **budget**
 * derived from the target, not a fixed channel count.
 *
 * Pure module: the numbers come in as arguments, so the arithmetic is tested
 * without Postgres or the worker.
 */

/** Channels one run may ask for. A guard against a typo, not a budget. */
export const HF_INGEST_CEILING = 50_000;
/** What a run asks for until someone saves a value on the dashboard. */
export const HF_INGEST_DEFAULT_TARGET = 1_000;
/** Rows per page the Hugging Face datasets-server returns. */
export const HF_INGEST_PAGE_SIZE = 100;
/** Pages one run may read before it starts with what it sampled. */
export const HF_INGEST_MIN_PAGES = 900;

/** Fixed overhead: one dispatch, one stale check, one progress write. */
export const HF_BUDGET_BASE_MS = 10 * 60 * 1000;
/**
 * Time one candidate is expected to cost. The paced calls are the floor — three
 * per candidate, so 3 × `HF_INGEST_CALL_GAP_MS` = 750 ms — and the climb up the
 * creator's own site sits on top, bounded by that site rather than by us.
 */
export const HF_BUDGET_MS_PER_CHANNEL = 3_000;
/**
 * Past this, the run stops and leaves the rest for a later tick. The catalog is
 * checked before each browse, so the channels already stored cost nothing to
 * walk past: resuming is cheap, and no run holds a worker slot for a day.
 */
export const HF_BUDGET_CEILING_MS = 12 * 60 * 60 * 1000;
/**
 * Dataset rows read per channel kept, for sizing the page budget. The sampler
 * drops a row when it is outside the subscriber band, outside the markets, or
 * has no upload. On the 23m-row dataset about one row in 37 survives (measured
 * 27 kept out of 1,000 rows), so the old 20-row assumption capped a 5,000
 * channel target at ~2,700 sampled ids: the page budget stopped the run long
 * before the requested count. Fifty leaves ~35% headroom without letting a
 * hopeless market read forever.
 */
export const HF_ROWS_PER_CHANNEL = 50;
/** The sampler's own pace: one page per gap, one page in flight by default. */
export const HF_SAMPLE_MS_PER_PAGE = 800;

export function clampHfTarget(value: unknown, ceiling: number = HF_INGEST_CEILING): number {
  const parsed = Math.floor(Number(value));
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  return Math.min(Math.max(1, ceiling), parsed);
}

/** How long one run of `target` channels may take, sampling included. */
export function hfRunBudgetMs(
  target: number,
  options: {
    baseMs?: number;
    msPerChannel?: number;
    ceilingMs?: number;
    rowsPerChannel?: number;
    minPages?: number;
    msPerPage?: number;
  } = {},
): number {
  const base = options.baseMs ?? HF_BUDGET_BASE_MS;
  const perChannel = Math.max(0, options.msPerChannel ?? HF_BUDGET_MS_PER_CHANNEL);
  const ceiling = options.ceilingMs ?? HF_BUDGET_CEILING_MS;
  const wanted = Number.isFinite(target) && target > 0 ? Math.floor(target) : 0;
  /* Sampling is paid from the same deadline: without its share, a scaled page
     budget could eat the enrich time and stop a run just short of the target. */
  const sampling = wanted > 0 ? hfSamplingBudgetMs(wanted, options) : 0;
  return Math.min(ceiling, Math.max(0, base) + sampling + wanted * perChannel);
}

/**
 * Dataset pages one run may read to find `target` channels. Scaled with the
 * target, because the sampler stops on the count it kept: a fixed page budget
 * becomes the real ceiling long before the channel count does.
 */
export function hfMaxPages(
  target: number,
  options: { rowsPerChannel?: number; minPages?: number } = {},
): number {
  const rowsPerChannel = Math.max(1, options.rowsPerChannel ?? HF_ROWS_PER_CHANNEL);
  const minPages = Math.max(1, options.minPages ?? HF_INGEST_MIN_PAGES);
  const wanted = Number.isFinite(target) && target > 0 ? Math.floor(target) : 1;
  return Math.max(minPages, Math.ceil((wanted * rowsPerChannel) / HF_INGEST_PAGE_SIZE));
}

/**
 * Time the sampling phase may take before the enrich phase starts. Priced at the
 * page cap, so it over-estimates: sampling stops when it has kept the target.
 * Added to the run budget when deciding whether a row is a corpse, because a
 * healthy long run spends this long before its first candidate is browsed.
 */
export function hfSamplingBudgetMs(
  target: number,
  options: { rowsPerChannel?: number; minPages?: number; msPerPage?: number } = {},
): number {
  const pages = hfMaxPages(target, options);
  return pages * Math.max(1, options.msPerPage ?? HF_SAMPLE_MS_PER_PAGE);
}
