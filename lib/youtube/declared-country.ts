import type { YouTubeFetch } from "@/lib/youtube/client";

/**
 * The country on the public About tab, read through InnerTube.
 * This is YouTube's web client, not the Data API, so it does not spend quota.
 * A missing field or a failed request leaves the country empty.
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
  return null;
}

function countryOnAbout(record: Record<string, unknown>): string | null {
  return countryLabel(record.country) || countryLabel(record.countryText);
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
  const about = asRecord(record.channelAboutFullMetadataRenderer) ?? asRecord(record.aboutChannelViewModel);
  if (about) {
    const label = countryOnAbout(about);
    if (label) return label;
  }
  for (const value of Object.values(record)) {
    const found = findAboutCountry(value);
    if (found) return found;
  }
  return null;
}

const BROWSE_TIMEOUT_MS = 8_000;
const BROWSE_RETRY_GAP_MS = 400;

async function browseAboutOnce(channelId: string, fetchImpl: YouTubeFetch): Promise<string | null> {
  let response: Awaited<ReturnType<YouTubeFetch>>;
  try {
    response = await fetchImpl(BROWSE_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "accept-language": "en",
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: "WEB",
            clientVersion: "2.20251120.01.00",
            hl: "en",
            gl: "US",
          },
        },
        browseId: channelId,
        params: ABOUT_PARAMS,
      }),
      signal: AbortSignal.timeout(BROWSE_TIMEOUT_MS),
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;
  const body = await response.json().catch(() => null);
  return declaredCountryFromBrowse(body);
}

/** About-tab country. One retry covers flaky InnerTube / rate limits. */
export async function readDeclaredCountry(channelId: string, fetchImpl: YouTubeFetch): Promise<string | null> {
  if (!channelId.startsWith("UC")) return null;
  const first = await browseAboutOnce(channelId, fetchImpl);
  if (first) return first;
  await new Promise<void>((resolve) => setTimeout(resolve, BROWSE_RETRY_GAP_MS));
  return browseAboutOnce(channelId, fetchImpl);
}
