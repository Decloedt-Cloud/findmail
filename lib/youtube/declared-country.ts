import type { YouTubeFetch } from "@/lib/youtube/client";

/**
 * The country on the public About panel.
 *
 * YouTube no longer returns About in `youtubei/v1/browse` with the old about
 * params. The country lives on `/channel/{id}/about` inside `ytInitialData`
 * (`aboutChannelViewModel.country`). Prefer the Invidious about page when the
 * catalog uses Invidious so the VPS does not hit youtube.com.
 */

const NAME_ALIASES: Record<string, string> = {
  "united states of america": "US",
  usa: "US",
  "u.s.a.": "US",
  "u.s.": "US",
  uk: "GB",
  "great britain": "GB",
  "south korea": "KR",
  "republic of korea": "KR",
  "korea, republic of": "KR",
  türkiye: "TR",
  turkey: "TR",
  "czech republic": "CZ",
  czechia: "CZ",
  "viet nam": "VN",
  vietnam: "VN",
  "cote d'ivoire": "CI",
  "côte d'ivoire": "CI",
  "ivory coast": "CI",
  "myanmar (burma)": "MM",
  burma: "MM",
  "north macedonia": "MK",
  macedonia: "MK",
  eswatini: "SZ",
  swaziland: "SZ",
  "cabo verde": "CV",
  "cape verde": "CV",
  kosovo: "XK",
};

const COUNTRY_ROW_TITLES = new Set([
  "country",
  "pays",
  "país",
  "pais",
  "land",
  "paese",
  "país/região",
  "country/region",
]);

let namesToCode: Map<string, string> | null = null;

function regionNames(): Map<string, string> {
  if (namesToCode) return namesToCode;
  const names = new Map<string, string>();
  const display = new Intl.DisplayNames(["en"], { type: "region" });
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  for (let first = 0; first < letters.length; first += 1) {
    for (let second = 0; second < letters.length; second += 1) {
      const code = `${letters[first]}${letters[second]}`;
      let name: string | undefined;
      try {
        name = display.of(code);
      } catch {
        name = undefined;
      }
      if (!name || name.toUpperCase() === code) continue;
      const key = name.toLowerCase();
      if (!names.has(key)) names.set(key, code);
    }
  }
  for (const [name, code] of Object.entries(NAME_ALIASES)) names.set(name, code);
  namesToCode = names;
  return names;
}

/** "France" and "FR" both become FR. An unknown label stays empty. */
export function countryCodeFromName(label: string): string | null {
  const trimmed = label.trim();
  if (/^[A-Za-z]{2}$/.test(trimmed)) return trimmed.toUpperCase();
  return regionNames().get(trimmed.toLowerCase()) ?? null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function countryLabel(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  const record = asRecord(value);
  if (!record) return null;
  if (typeof record.simpleText === "string" && record.simpleText.trim()) return record.simpleText.trim();
  if (typeof record.content === "string" && record.content.trim()) return record.content.trim();
  if (typeof record.label === "string" && record.label.trim()) return record.label.trim();
  return null;
}

function countryOnAbout(record: Record<string, unknown>): string | null {
  return countryLabel(record.country) || countryLabel(record.countryText);
}

function rowTitle(value: unknown): string {
  return (countryLabel(value) || "").trim().toLowerCase();
}

function countryFromMetadataRows(rows: unknown): string | null {
  if (!Array.isArray(rows)) return null;
  for (const row of rows) {
    const record = asRecord(row);
    if (!record) continue;
    const title = rowTitle(record.title) || rowTitle(record.key) || rowTitle(record.label);
    if (!title || !COUNTRY_ROW_TITLES.has(title)) continue;
    const contents = Array.isArray(record.contents) ? record.contents : Array.isArray(record.values) ? record.values : [];
    for (const cell of contents) {
      const label = countryLabel(cell) || countryLabel(asRecord(cell)?.text);
      if (label) return label;
    }
    const direct = countryLabel(record.content) || countryLabel(record.value) || countryLabel(record.text);
    if (direct) return direct;
  }
  return null;
}

function countryFromAboutRecord(about: Record<string, unknown>): string | null {
  return (
    countryOnAbout(about) ||
    countryFromMetadataRows(about.metadataRows) ||
    countryFromMetadataRows(about.additionalInfoRows) ||
    countryFromMetadataRows(asRecord(about.additionalInfoViewModel)?.metadataRows)
  );
}

/** Pulls the About-panel country out of ytInitialData / InnerTube JSON. */
export function declaredCountryFromBrowse(body: unknown): string | null {
  const label = findAboutCountry(body);
  return label ? countryCodeFromName(label) : null;
}

function findAboutCountry(node: unknown): string | null {
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findAboutCountry(item);
      if (found) return found;
    }
    return null;
  }
  const record = asRecord(node);
  if (!record) return null;
  const about =
    asRecord(record.channelAboutFullMetadataRenderer) ?? asRecord(record.aboutChannelViewModel);
  if (about) {
    const label = countryFromAboutRecord(about);
    if (label) return label;
  }
  const rowHit = countryFromMetadataRows(record.metadataRows);
  if (rowHit) return rowHit;
  for (const value of Object.values(record)) {
    const found = findAboutCountry(value);
    if (found) return found;
  }
  return null;
}

/** Extract the JSON object after `ytInitialData =`. */
export function extractYtInitialData(html: string): unknown | null {
  const markers = ["var ytInitialData = ", "ytInitialData = ", 'window["ytInitialData"] = '];
  let start = -1;
  let markerLen = 0;
  for (const marker of markers) {
    const at = html.indexOf(marker);
    if (at >= 0 && (start < 0 || at < start)) {
      start = at;
      markerLen = marker.length;
    }
  }
  if (start < 0) return null;
  let i = start + markerLen;
  while (i < html.length && /\s/.test(html[i]!)) i += 1;
  if (html[i] !== "{") return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let cursor = i; cursor < html.length; cursor += 1) {
    const ch = html[cursor]!;
    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(i, cursor + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

const ABOUT_TIMEOUT_MS = 15_000;
const ABOUT_RETRY_GAP_MS = 400;

export type DeclaredCountryAttempt = {
  source: string;
  status: number | null;
  ok: boolean;
  error?: string;
  country: string | null;
};

function aboutUrls(channelId: string, _invidiousOrigin?: string | null): Array<{ source: string; url: string }> {
  // About moved out of InnerTube browse into the /about page engagement panel.
  // Invidious HTML does not embed aboutChannelViewModel — always use YouTube.
  void _invidiousOrigin;
  return [{ source: "youtube-about", url: `https://www.youtube.com/channel/${channelId}/about` }];
}

async function fetchAboutOnce(
  url: string,
  source: string,
  fetchImpl: YouTubeFetch,
): Promise<{ country: string | null; attempt: DeclaredCountryAttempt }> {
  let response: Awaited<ReturnType<YouTubeFetch>>;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: {
        "accept-language": "en-US,en;q=0.9",
        accept: "text/html,application/xhtml+xml",
        "user-agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
      },
      signal: AbortSignal.timeout(ABOUT_TIMEOUT_MS),
      redirect: "follow",
    });
  } catch (error) {
    return {
      country: null,
      attempt: {
        source,
        status: null,
        ok: false,
        error: error instanceof Error ? error.message.slice(0, 120) : "request failed",
        country: null,
      },
    };
  }

  if (!response.ok) {
    return {
      country: null,
      attempt: { source, status: response.status, ok: false, country: null },
    };
  }

  const html = response.text ? await response.text().catch(() => "") : "";
  const data = extractYtInitialData(html);
  if (!data) {
    return {
      country: null,
      attempt: {
        source,
        status: response.status,
        ok: true,
        error: !response.text
          ? "no html body"
          : html.toLowerCase().includes("consent")
            ? "consent wall"
            : "no ytInitialData",
        country: null,
      },
    };
  }

  const country = declaredCountryFromBrowse(data);
  return {
    country,
    attempt: { source, status: response.status, ok: true, country },
  };
}

/** About-panel country from the channel about page. */
export async function readDeclaredCountry(
  channelId: string,
  fetchImpl: YouTubeFetch,
  options?: { invidiousOrigin?: string | null },
): Promise<string | null> {
  const result = await readDeclaredCountryDetailed(channelId, fetchImpl, options);
  return result.country;
}

/** Same as `readDeclaredCountry`, with per-attempt details for backfill diagnostics. */
export async function readDeclaredCountryDetailed(
  channelId: string,
  fetchImpl: YouTubeFetch,
  options?: { invidiousOrigin?: string | null },
): Promise<{ country: string | null; attempts: DeclaredCountryAttempt[] }> {
  const attempts: DeclaredCountryAttempt[] = [];
  if (!channelId.startsWith("UC")) return { country: null, attempts };

  for (const target of aboutUrls(channelId, options?.invidiousOrigin)) {
    const first = await fetchAboutOnce(target.url, target.source, fetchImpl);
    attempts.push(first.attempt);
    if (first.country) return { country: first.country, attempts };

    await new Promise<void>((resolve) => setTimeout(resolve, ABOUT_RETRY_GAP_MS));
    const second = await fetchAboutOnce(target.url, target.source, fetchImpl);
    attempts.push(second.attempt);
    if (second.country) return { country: second.country, attempts };
  }

  return { country: null, attempts };
}
