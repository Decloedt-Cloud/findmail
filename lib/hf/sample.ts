/**
 * Sampling one public Hugging Face dataset of YouTube channels.
 *
 * The dataset is 23.8M records in one 43.9 GB Parquet file. We never download
 * it: the Hugging Face datasets-server pages the rows over HTTP. Rows are read
 * at random offsets, which gives an unbiased draw over the whole population
 * instead of the first N rows of a file whose order means nothing.
 *
 * Two filters belong here rather than downstream, so neither caller pays to
 * enrich a channel that would be thrown away:
 *
 *   - the catalog band (`MIN_CREATOR_SUBSCRIBERS` … `MAX_CREATOR_SUBSCRIBERS`),
 *   - a market in `SLICE_COUNTRIES`, the same list the harvest rotates on.
 *
 * The band is the dataset's own figure and is only as fresh as the last
 * scrape.exchange torrent, so a channel sitting on the 1M line may have moved.
 *
 * Callers:
 *   - `scripts/fetch-hf-channels.ts` writes a CSV for Import → CSV;
 *   - `scripts/ingest-hf-channels.ts` and the `INGEST_HF_CHANNELS` job store
 *     straight into the catalog the way the continuous harvest does, with no
 *     file in between.
 */

import { MAX_CREATOR_SUBSCRIBERS, MIN_CREATOR_SUBSCRIBERS } from "@/lib/constants";
import { SLICE_COUNTRIES } from "@/lib/jobs/harvest-slice";

/**
 * The upstream dataset. It is renamed (`9m-plus` → `7m-plus` → `23m-plus` …)
 * as scrape.exchange republishes it, and a renamed name is an error on every
 * page, not a slower run — see `isFatalDatasetError` below, and check
 * `https://datasets-server.huggingface.co/is-valid?dataset=<name>` before
 * bumping it.
 */
export const HF_DATASET = "ScrapeExchange/youtube-channel-40m-plus";
const HF_CONFIG = "boinko-youtube-channel-0.0.2";
const HF_SPLIT = "train";
/** `num_rows_total` from the datasets-server, needed to pick random offsets. */
const TOTAL_ROWS = 40_003_051;
const PAGE_SIZE = 100;

/**
 * Anonymous requests share one rate-limit bucket per IP, and a few hundred
 * pages empty it for hours. A free read token moves the run to a per-account
 * quota; the token is read at call time so `.env` (loaded by the entry point)
 * and the process environment both work.
 */
function hfToken() {
  return process.env.HF_TOKEN ?? process.env.HUGGINGFACE_TOKEN ?? "";
}

/**
 * The datasets-server answers about two requests per second before it starts
 * returning 429, so the defaults stay low and every batch is followed by a gap.
 */
const DEFAULT_CONCURRENCY = 1;
const DEFAULT_GAP_MS = 800;
/**
 * How often the sampler reports progress. The dashboard polls every 5s and
 * throttles its own writes to one per 2s, so a faster report buys nothing; a
 * slower one is what made the card look frozen during sampling.
 */
const PROGRESS_INTERVAL_MS = 5_000;
/** How long one page may keep retrying before the run gives up on it. */
const PAGE_BUDGET_MS = 10 * 60 * 1000;

/**
 * Errors that answer the same way on *every* page: the dataset was renamed,
 * removed, gated, or the config/split no longer exists. `HTTP 401/403/404` is
 * in the same family — the datasets-server answers it when the name is wrong.
 *
 * Retrying those is not slow, it is silent: each page would burn the whole
 * `PAGE_BUDGET_MS` and the run would look frozen for days while writing its
 * heartbeat. They end the run instead, with Hugging Face's own message.
 */
const FATAL_DATASET_ERROR =
  /renamed|does not exist|not found|unknown (dataset|config|split)|unsupported dataset|invalid (dataset|config|split)|http 40[134]/i;

function isFatalDatasetError(message: string): boolean {
  return FATAL_DATASET_ERROR.test(message);
}

type HfRow = {
  channel_id: string | null;
  title: string | null;
  description: string | null;
  country: string | null;
  external_urls: string | null;
  channel_links: string | null;
  subscriber_count: number | null;
  video_count: number | null;
};

export type ChannelLinks = {
  website: string;
  instagram: string;
  twitter: string;
  tiktok: string;
};

export type HfChannel = {
  channelId: string;
  title: string;
  /** ISO code from the dataset; empty when the channel declares none. */
  country: string;
  subscriberCount: number;
  /** Links the creator declared on the channel, before any crawl. */
  links: ChannelLinks;
};

export type SampleResult = {
  channels: HfChannel[];
  scanned: number;
  pages: number;
  failures: number;
  /** Set when the run could not continue at all; whatever was collected is kept. */
  fatal: string | null;
  target: number;
};

export type SampleOptions = {
  target: number;
  maxPages?: number;
  concurrency?: number;
  gapMs?: number;
  markets?: readonly string[];
  requireContact?: boolean;
  allowUnknownCountry?: boolean;
  onProgress?: (state: { pages: number; scanned: number; kept: number }) => void;
  /**
   * Checked once per page batch. Return true to stop sampling and hand back
   * what was collected — the job uses it to honour a cancel request without
   * waiting for the whole page budget.
   */
  shouldStop?: () => boolean | Promise<boolean>;
};

/** Hosts that are YouTube plumbing, never a creator's own site. */
const IGNORED_HOSTS = [
  "youtube.com",
  "youtu.be",
  "google.com",
  "googleusercontent.com",
  "gmail.com",
  "support.google.com",
  "policies.google.com",
];

export function hasContact(links: ChannelLinks) {
  return Boolean(links.website || links.instagram || links.twitter || links.tiktok);
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return null;
  }
}

function httpUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * `external_urls` and `channel_links` are JSON arrays kept as text by the
 * dataset. Both carry creator-declared links; only an http(s) address whose
 * host points at a real destination is kept.
 */
function readLinks(raw: string | null, into: ChannelLinks) {
  if (!raw) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (!Array.isArray(parsed)) return;
  for (const entry of parsed) {
    const candidate = entry && typeof entry === "object" ? (entry as { url?: unknown }) : null;
    const url = httpUrl(candidate?.url);
    if (!url) continue;
    const host = hostOf(url);
    if (!host || IGNORED_HOSTS.some((ignored) => host === ignored || host.endsWith(`.${ignored}`))) continue;
    if (host === "instagram.com" || host.endsWith(".instagram.com")) {
      into.instagram ||= url;
    } else if (host === "twitter.com" || host === "x.com" || host.endsWith(".twitter.com")) {
      into.twitter ||= url;
    } else if (host === "tiktok.com" || host.endsWith(".tiktok.com")) {
      into.tiktok ||= url;
    } else {
      into.website ||= url;
    }
  }
}

function toChannel(raw: HfRow, markets: ReadonlySet<string>, allowUnknownCountry: boolean): HfChannel | null {
  const channelId = raw.channel_id?.trim();
  if (!channelId || !channelId.startsWith("UC")) return null;

  const subscribers = raw.subscriber_count;
  if (subscribers == null) return null;
  if (subscribers < MIN_CREATOR_SUBSCRIBERS || subscribers > MAX_CREATOR_SUBSCRIBERS) return null;

  // A channel with no upload has nothing to show and fails `qualifiesForStorage`.
  if (!raw.video_count || raw.video_count < 1) return null;

  const country = raw.country?.trim().toUpperCase() ?? "";
  const knownMarket = /^[A-Z]{2}$/.test(country) && markets.has(country);
  if (!knownMarket && !(allowUnknownCountry && !country)) return null;

  const links: ChannelLinks = { website: "", instagram: "", twitter: "", tiktok: "" };
  readLinks(raw.external_urls, links);
  readLinks(raw.channel_links, links);

  return {
    channelId,
    title: (raw.title ?? "").trim() || channelId,
    country: knownMarket ? country : "",
    subscriberCount: subscribers,
    links,
  };
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchPage(offset: number): Promise<HfRow[]> {
  const url = new URL("https://datasets-server.huggingface.co/rows");
  url.searchParams.set("dataset", HF_DATASET);
  url.searchParams.set("config", HF_CONFIG);
  url.searchParams.set("split", HF_SPLIT);
  url.searchParams.set("offset", String(offset));
  url.searchParams.set("length", String(PAGE_SIZE));

  const token = hfToken();
  const deadline = Date.now() + PAGE_BUDGET_MS;
  let lastError = "";
  let attempt = 0;
  while (Date.now() < deadline) {
    attempt += 1;
    if (attempt > 1) await sleep(Math.min(60_000, 1_000 * 2 ** Math.min(attempt, 6)));
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(30_000),
        headers: token ? { authorization: `Bearer ${token}` } : undefined,
      });
      if (!response.ok) {
        lastError = `HTTP ${response.status}`;
        if (response.status === 429) {
          /* Anonymous callers share one IP bucket: a few hundred pages exhaust
             it, and waiting does not give it back. A token moves the run to a
             per-account quota, so this is the one failure waiting cannot fix. */
          if (!token) {
            lastError =
              "Hugging Face rate-limited this IP. Set HF_TOKEN (a free read token from https://huggingface.co/settings/tokens) and run again.";
            break;
          }
          const retryAfter = Number(response.headers.get("retry-after"));
          await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1_000 : 20_000);
          continue;
        }
        if (response.status >= 500) continue;
        break;
      }
      const payload = (await response.json()) as { rows?: { row: HfRow }[]; error?: string };
      if (payload.error) {
        lastError = payload.error;
        /* The name is gone: waiting ten minutes on this page only makes the
           run look alive while it can never read a row. */
        if (isFatalDatasetError(payload.error)) break;
        if (/index is loading|may take longer/i.test(payload.error)) await sleep(30_000);
        else if (/too many requests|rate/i.test(payload.error)) await sleep(10_000);
        /* Unclassified: back off a little instead of hammering the server. */
        else await sleep(5_000);
        continue;
      }
      return (payload.rows ?? []).map((entry) => entry.row);
    } catch (error) {
      lastError = error instanceof Error ? error.message : "request failed";
    }
  }
  throw new Error(`Could not read offset ${offset}: ${lastError}`);
}

export function sampleMarkets(requested?: string[]) {
  const codes = (requested ?? [...SLICE_COUNTRIES])
    .map((code) => code.trim().toUpperCase())
    .filter((code) => /^[A-Z]{2}$/.test(code));
  if (codes.length === 0) throw new Error("Markets must list at least one 2-letter code");
  return codes;
}

/**
 * Preflight: asks the datasets-server whether the configured dataset, config and split still exist,
 * before any page is read. Returns a French message when the run must not start, or null when it can.
 * A transient answer (429, 5xx, network) returns null: the page-level retries handle those.
 */
export async function checkHfDataset(): Promise<string | null> {
  const url = new URL("https://datasets-server.huggingface.co/splits");
  url.searchParams.set("dataset", HF_DATASET);
  const token = hfToken();

  let response: Response;
  try {
    response = await fetch(url, {
      signal: AbortSignal.timeout(30_000),
      headers: token ? { authorization: `Bearer ${token}` } : undefined,
    });
  } catch {
    return null;
  }

  let payload: { splits?: { config: string; split: string }[]; error?: string } = {};
  try {
    payload = (await response.json()) as typeof payload;
  } catch {
    payload = {};
  }

  if (response.status === 404 || (payload.error && isFatalDatasetError(payload.error))) {
    const detail = payload.error ?? `HTTP ${response.status}`;
    return `Dataset renommé ou introuvable : mets à jour HF_DATASET dans lib/hf/sample.ts (${HF_DATASET} n'est plus valide sur Hugging Face). Détail : ${detail}`;
  }
  if (response.status === 401 || response.status === 403) {
    return `Dataset inaccessible (HTTP ${response.status}) : vérifie HF_TOKEN.`;
  }
  if (!response.ok) return null;

  const hasSplit = (payload.splits ?? []).some((entry) => entry.config === HF_CONFIG && entry.split === HF_SPLIT);
  if (!hasSplit) {
    return `Config ou split introuvable pour ${HF_DATASET} (attendu : ${HF_CONFIG} / ${HF_SPLIT}). Mets à jour HF_CONFIG et HF_SPLIT dans lib/hf/sample.ts.`;
  }
  return null;
}

/** Draws in-band channels at random offsets until `target` is reached or the page budget runs out. */
export async function sampleHfChannels(options: SampleOptions): Promise<SampleResult> {
  const marketsList = sampleMarkets(options.markets ? [...options.markets] : undefined);
  const markets = new Set(marketsList);

  const preflightError = await checkHfDataset();
  if (preflightError) {
    return { channels: [], scanned: 0, pages: 0, failures: 0, fatal: preflightError, target: options.target };
  }
  const maxPages = options.maxPages ?? 900;
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  const gapMs = options.gapMs ?? DEFAULT_GAP_MS;
  const allowUnknownCountry = options.allowUnknownCountry ?? false;
  const requireContact = options.requireContact ?? false;

  const seen = new Set<string>();
  const channels: HfChannel[] = [];
  let scanned = 0;
  let pages = 0;
  let failures = 0;
  let fatal: string | null = null;
  /* Progress is time-based, not page-based. A page counter tied the report to
     the number of pages read, so a slow instance could sample for minutes
     without the card or the CLI showing that anything was happening. */
  let lastProgressAt = 0;

  let nextOffset = 0;
  let exhausted = false;
  const takeOffset = () => {
    if (exhausted) return null;
    nextOffset += 1;
    if (nextOffset > maxPages) {
      exhausted = true;
      return null;
    }
    return Math.floor(Math.random() * (TOTAL_ROWS - PAGE_SIZE));
  };

  while (channels.length < options.target && !exhausted) {
    if (options.shouldStop && (await options.shouldStop())) break;
    const batch = Array.from({ length: concurrency }, takeOffset).filter(
      (offset): offset is number => offset != null,
    );
    if (batch.length === 0) break;

    const results = await Promise.allSettled(batch.map((offset) => fetchPage(offset)));
    for (const result of results) {
      pages += 1;
      if (result.status === "rejected") {
        const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
        /* Nothing to wait for: every page would fail the same way. A renamed
           dataset lands here too — the page threw on its first answer. */
        if (message.includes("HF_TOKEN") || isFatalDatasetError(message)) {
          fatal = message;
          break;
        }
        failures += 1;
        if (failures % 5 === 1) console.warn(`  … ${message}`);
        continue;
      }
      for (const raw of result.value) {
        scanned += 1;
        if (seen.has(raw.channel_id ?? "")) continue;
        const channel = toChannel(raw, markets, allowUnknownCountry);
        if (!channel) continue;
        if (requireContact && !hasContact(channel.links)) continue;
        seen.add(channel.channelId);
        channels.push(channel);
        if (channels.length >= options.target) break;
      }
      if (channels.length >= options.target) break;
    }

    if (fatal) break;

    if (Date.now() - lastProgressAt >= PROGRESS_INTERVAL_MS) {
      lastProgressAt = Date.now();
      options.onProgress?.({ pages, scanned, kept: channels.length });
    }
    if (channels.length < options.target) await sleep(gapMs);
  }

  return { channels, scanned, pages, failures, fatal, target: options.target };
}
