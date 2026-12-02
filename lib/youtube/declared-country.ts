import type { YouTubeFetch } from "@/lib/youtube/client";

/**
 * The country on the public About tab, read through InnerTube.
 * This is YouTube's web client, not the Data API, so it does not spend quota.
 * A missing field or a failed request leaves the country empty.
 *
 * Datacenter IPs often get empty/blocked WEB replies, so ANDROID is tried first
 * (same approach Invidious uses for browse).
 */

const BROWSE_URL = "https://www.youtube.com/youtubei/v1/browse?prettyPrint=false";
/** About tab. The channel home response often omits the country. */
const ABOUT_PARAMS = "EgVhYm91dPIGBAoCEgA=";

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

type BrowseClient = {
  name: string;
  version: string;
  userAgent?: string;
  androidSdkVersion?: number;
  osName?: string;
  osVersion?: string;
  platform?: string;
};

/** ANDROID first — WEB from a VPS is often empty or consent-walled. */
const BROWSE_CLIENTS: BrowseClient[] = [
  {
    name: "ANDROID",
    version: "19.29.366",
    userAgent: "com.google.android.youtube/19.29.366 (Linux; U; Android 14; en_US) gzip",
    androidSdkVersion: 34,
    osName: "Android",
    osVersion: "14",
    platform: "MOBILE",
  },
  {
    name: "WEB",
    version: "2.20260722.01.00",
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
    osName: "Windows",
    osVersion: "10.0",
    platform: "DESKTOP",
  },
];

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

/** About metadata rows shaped like { title, contents: [{ content: "France" }] }. */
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

/** Pulls the About-tab country out of an InnerTube browse payload. */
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

const BROWSE_TIMEOUT_MS = 12_000;
const BROWSE_RETRY_GAP_MS = 500;

export type DeclaredCountryAttempt = {
  client: string;
  status: number | null;
  ok: boolean;
  error?: string;
  country: string | null;
};

function clientContext(client: BrowseClient) {
  const context: Record<string, string | number> = {
    hl: "en",
    gl: "US",
    clientName: client.name,
    clientVersion: client.version,
  };
  if (client.androidSdkVersion != null) context.androidSdkVersion = client.androidSdkVersion;
  if (client.osName) context.osName = client.osName;
  if (client.osVersion) context.osVersion = client.osVersion;
  if (client.platform) context.platform = client.platform;
  return { client: context };
}

async function browseAboutOnce(
  channelId: string,
  fetchImpl: YouTubeFetch,
  client: BrowseClient,
): Promise<{ country: string | null; attempt: DeclaredCountryAttempt }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "accept-language": "en-US,en;q=0.9",
    "x-youtube-client-name": client.name === "ANDROID" ? "3" : "1",
    "x-youtube-client-version": client.version,
  };
  if (client.userAgent) headers["user-agent"] = client.userAgent;

  let response: Awaited<ReturnType<YouTubeFetch>>;
  try {
    response = await fetchImpl(BROWSE_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({
        context: clientContext(client),
        browseId: channelId,
        params: ABOUT_PARAMS,
      }),
      signal: AbortSignal.timeout(BROWSE_TIMEOUT_MS),
    });
  } catch (error) {
    return {
      country: null,
      attempt: {
        client: client.name,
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
      attempt: {
        client: client.name,
        status: response.status,
        ok: false,
        country: null,
      },
    };
  }

  const body = await response.json().catch(() => null);
  const country = declaredCountryFromBrowse(body);
  return {
    country,
    attempt: {
      client: client.name,
      status: response.status,
      ok: true,
      country,
    },
  };
}

/** About-tab country. ANDROID then WEB, each with one retry. */
export async function readDeclaredCountry(channelId: string, fetchImpl: YouTubeFetch): Promise<string | null> {
  const result = await readDeclaredCountryDetailed(channelId, fetchImpl);
  return result.country;
}

/** Same as `readDeclaredCountry`, with per-attempt details for backfill diagnostics. */
export async function readDeclaredCountryDetailed(
  channelId: string,
  fetchImpl: YouTubeFetch,
): Promise<{ country: string | null; attempts: DeclaredCountryAttempt[] }> {
  const attempts: DeclaredCountryAttempt[] = [];
  if (!channelId.startsWith("UC")) return { country: null, attempts };

  for (const client of BROWSE_CLIENTS) {
    const first = await browseAboutOnce(channelId, fetchImpl, client);
    attempts.push(first.attempt);
    if (first.country) return { country: first.country, attempts };

    await new Promise<void>((resolve) => setTimeout(resolve, BROWSE_RETRY_GAP_MS));
    const second = await browseAboutOnce(channelId, fetchImpl, client);
    attempts.push(second.attempt);
    if (second.country) return { country: second.country, attempts };
  }

  return { country: null, attempts };
}
