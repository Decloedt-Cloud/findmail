import type { YouTubeFetch } from "@/lib/youtube/client";

/**
 * The country on the public About panel.
 *
 * YouTube no longer returns About in `youtubei/v1/browse` with the old about
 * params. The country lives on `/channel/{id}/about` inside `ytInitialData`
 * (`aboutChannelViewModel.country`). Prefer the Invidious about page when the
 * catalog uses Invidious so the VPS does not hit youtube.com.
 */

/**
 * Official ISO 3166-1 alpha-2 codes, plus XK (Kosovo) which the app already
 * stores. The label table is built from this list only.
 *
 * Never build it from every two-letter code `Intl` accepts: ICU still resolves
 * retired codes to the living country's label (DD → "Germany", BU → "Myanmar",
 * CS → "Serbia", VD → "Vietnam", RH → "Zimbabwe"…). Taking the alphabetically
 * first code then picked the retired one — every German channel came back as
 * "DD", and a `--region DE` run dropped each of them as out of region.
 */
const ISO_COUNTRY_CODES = [
  "AD", "AE", "AF", "AG", "AI", "AL", "AM", "AO", "AQ", "AR", "AS", "AT", "AU", "AW", "AX", "AZ",
  "BA", "BB", "BD", "BE", "BF", "BG", "BH", "BI", "BJ", "BL", "BM", "BN", "BO", "BQ", "BR", "BS",
  "BT", "BV", "BW", "BY", "BZ",
  "CA", "CC", "CD", "CF", "CG", "CH", "CI", "CK", "CL", "CM", "CN", "CO", "CR", "CU", "CV", "CW",
  "CX", "CY", "CZ",
  "DE", "DJ", "DK", "DM", "DO", "DZ",
  "EC", "EE", "EG", "EH", "ER", "ES", "ET",
  "FI", "FJ", "FK", "FM", "FO", "FR",
  "GA", "GB", "GD", "GE", "GF", "GG", "GH", "GI", "GL", "GM", "GN", "GP", "GQ", "GR", "GS", "GT",
  "GU", "GW", "GY",
  "HK", "HM", "HN", "HR", "HT", "HU",
  "ID", "IE", "IL", "IM", "IN", "IO", "IQ", "IR", "IS", "IT",
  "JE", "JM", "JO", "JP",
  "KE", "KG", "KH", "KI", "KM", "KN", "KP", "KR", "KW", "KY", "KZ",
  "LA", "LB", "LC", "LI", "LK", "LR", "LS", "LT", "LU", "LV", "LY",
  "MA", "MC", "MD", "ME", "MF", "MG", "MH", "MK", "ML", "MM", "MN", "MO", "MP", "MQ", "MR", "MS",
  "MT", "MU", "MV", "MW", "MX", "MY", "MZ",
  "NA", "NC", "NE", "NF", "NG", "NI", "NL", "NO", "NP", "NR", "NU", "NZ",
  "OM",
  "PA", "PE", "PF", "PG", "PH", "PK", "PL", "PM", "PN", "PR", "PS", "PT", "PW", "PY",
  "QA",
  "RE", "RO", "RS", "RU", "RW",
  "SA", "SB", "SC", "SD", "SE", "SG", "SH", "SI", "SJ", "SK", "SL", "SM", "SN", "SO", "SR", "SS",
  "ST", "SV", "SX", "SY", "SZ",
  "TC", "TD", "TF", "TG", "TH", "TJ", "TK", "TL", "TM", "TN", "TO", "TR", "TT", "TV", "TW", "TZ",
  "UA", "UG", "UM", "US", "UY", "UZ",
  "VA", "VC", "VE", "VG", "VI", "VN", "VU",
  "WF", "WS",
  "YE", "YT",
  "ZA", "ZM", "ZW",
  "XK",
] as const;

const ISO_COUNTRY_CODE_SET = new Set<string>(ISO_COUNTRY_CODES);

/** Names YouTube shows that differ from the ICU label of the same code. */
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
  "viet nam": "VN",
  "cote d'ivoire": "CI",
  "côte d'ivoire": "CI",
  "cote d ivoire": "CI",
  "ivory coast": "CI",
  burma: "MM",
  myanmar: "MM",
  "north macedonia": "MK",
  macedonia: "MK",
  eswatini: "SZ",
  swaziland: "SZ",
  "cabo verde": "CV",
  "cape verde": "CV",
  kosovo: "XK",
  "hong kong": "HK",
  macau: "MO",
  "republic of the congo": "CG",
  "congo brazzaville": "CG",
  "democratic republic of the congo": "CD",
  "dr congo": "CD",
  "congo kinshasa": "CD",
  "east timor": "TL",
  "holy see": "VA",
  palestine: "PS",
  "russian federation": "RU",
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

/**
 * One spelling for a label: no diacritics, no punctuation, `&` read as `and`.
 * "Côte d'Ivoire", "Cote d Ivoire" and "cote d'ivoire" all fold to one key.
 */
function labelKey(label: string): string {
  return label
    .replace(/['’]/g, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Locales whose country labels YouTube may print.
 *
 * The page follows the requesting IP as much as `accept-language`, so a server
 * sitting in Europe receives `"États-Unis"` even when English is asked for. The
 * English table alone turned that into `null`, and a channel with no country is
 * dropped downstream — which is how an entire French marketing sweep ended up
 * "0 kept, 46% wrong country" while being full of French creators.
 *
 * Every label is folded to a diacritic-free key (`labelKey`), so "États-Unis",
 * "Etats Unis" and "etats-unis" are one entry. English is built first, so where
 * two languages disagree about a name the English code wins.
 *
 * A label in a script `labelKey` cannot fold (Arabic) yields an empty key and is
 * skipped — it contributes nothing rather than colliding with everything.
 */
const COUNTRY_NAME_LOCALES = ["en", "fr", "de", "es", "it", "nl", "pt", "pl", "sv"] as const;

function regionNames(): Map<string, string> {
  if (namesToCode) return namesToCode;
  const names = new Map<string, string>();
  for (const locale of COUNTRY_NAME_LOCALES) {
    let display: Intl.DisplayNames;
    try {
      display = new Intl.DisplayNames([locale], { type: "region" });
    } catch {
      /* An ICU build without the locale: the others still answer. */
      continue;
    }
    for (const code of ISO_COUNTRY_CODES) {
      let label: string | undefined;
      try {
        label = display.of(code);
      } catch {
        label = undefined;
      }
      /* An unsupported code comes back as the code itself — that is not a name. */
      if (!label || label === code) continue;
      // "Myanmar (Burma)" also answers to "Myanmar"; the bare name is what people type.
      for (const variant of [label, label.replace(/\(.*?\)/g, " ")]) {
        const key = labelKey(variant);
        if (key && !names.has(key)) names.set(key, code);
      }
    }
  }
  for (const [name, code] of Object.entries(NAME_ALIASES)) {
    const key = labelKey(name);
    if (key) names.set(key, code);
  }
  namesToCode = names;
  return names;
}

/** "France" and "FR" both become FR. An unknown label stays empty. */
export function countryCodeFromName(label: string): string | null {
  const trimmed = label.trim();
  if (/^[A-Za-z]{2}$/.test(trimmed)) {
    // A bare two-letter label must be a live code — "DD" is retired, not Germany.
    const code = trimmed.toUpperCase();
    return ISO_COUNTRY_CODE_SET.has(code) ? code : null;
  }
  return regionNames().get(labelKey(trimmed)) ?? null;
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

/** The string a YouTube text node carries, whichever shape it took. */
function contentText(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  const record = asRecord(value);
  if (!record) return null;
  if (typeof record.content === "string" && record.content.trim()) return record.content.trim();
  if (typeof record.simpleText === "string" && record.simpleText.trim()) return record.simpleText.trim();
  return null;
}

/**
 * The destination of a YouTube click-through wrapper.
 *
 * A link in the About panel is wrapped in `youtube.com/redirect?...&q=<target>`.
 * The display text ("em-lyon.com") is usually enough, but it is creator-typed
 * and can be a label ("My shop"); the wrapper always carries the real target.
 */
function redirectTarget(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const at = value.indexOf("/redirect?");
  if (at < 0) return null;
  try {
    const url = new URL(value.startsWith("http") ? value : `https://www.youtube.com${value.slice(at)}`);
    const target = url.searchParams.get("q");
    return target ? decodeURIComponent(target) : null;
  } catch {
    return null;
  }
}

/** More than any creator publishes; a bound so a malformed page cannot loop. */
const ABOUT_MAX_LINKS = 20;

function externalLinkBlocks(node: unknown, found: Record<string, unknown>[]): void {
  if (found.length >= ABOUT_MAX_LINKS) return;
  if (Array.isArray(node)) {
    for (const item of node) externalLinkBlocks(item, found);
    return;
  }
  const record = asRecord(node);
  if (!record) return;
  const block = asRecord(record.channelExternalLinkViewModel);
  if (block) {
    found.push(block);
    return;
  }
  for (const value of Object.values(record)) externalLinkBlocks(value, found);
}

/**
 * The URLs the About panel's Links section publishes.
 *
 * Deliberately not part of the country read's contract: a channel can declare a
 * country and still list no link, and a page can list links while omitting the
 * country. Both live on one page, one parse, so both are returned together —
 * the harvest fetches this page for every candidate already.
 */
export function channelLinksFromAbout(body: unknown): string[] {
  const blocks: Record<string, unknown>[] = [];
  externalLinkBlocks(body, blocks);
  const links: string[] = [];
  const seen = new Set<string>();
  const push = (value: string | null) => {
    const clean = (value ?? "").trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    links.push(clean);
  };
  for (const block of blocks) {
    /* The creator-typed text first: it is the readable form the crawler's
       bare-domain reader was built for. The wrapper's target is the fallback for
       a block that only carries a label. */
    push(contentText(block.link) ?? contentText(asRecord(block.link)?.content));
    const runs = Array.isArray(asRecord(block.link)?.commandRuns) ? (asRecord(block.link)!.commandRuns as unknown[]) : [];
    for (const run of runs) {
      const command = asRecord(asRecord(asRecord(run)?.onTap)?.innertubeCommand);
      const web = asRecord(asRecord(asRecord(command)?.commandMetadata)?.webCommandMetadata);
      push(redirectTarget(contentText(web?.url)));
    }
  }
  return links;
}

/** The About-panel country as YouTube spells it, before ISO mapping. */
export function declaredCountryLabelFromBrowse(body: unknown): string | null {
  return findAboutCountry(body);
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

/** The object literal that starts at `from`, balanced over nested braces and strings. */
function parseObjectAt(html: string, from: number): unknown | null {
  let i = from;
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

/**
 * Extract the JSON object after `ytInitialData =`.
 *
 * A page carries several assignments, and the earliest marker is not always the
 * JSON one — the About page can print `ytInitialData = ` inside a config string
 * first. Trying only the first offset returned null on a perfectly good page,
 * which read as "this channel declares no country" and dropped it.
 */
export function extractYtInitialData(html: string): unknown | null {
  const markers = ["var ytInitialData = ", "ytInitialData = ", 'window["ytInitialData"] = '];
  const starts: number[] = [];
  for (const marker of markers) {
    let at = html.indexOf(marker);
    while (at >= 0 && starts.length < 24) {
      starts.push(at + marker.length);
      at = html.indexOf(marker, at + marker.length);
    }
  }
  starts.sort((a, b) => a - b);
  for (const start of starts) {
    const parsed = parseObjectAt(html, start);
    if (parsed) return parsed;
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
  /** The label YouTube printed, kept when it maps to no code. */
  label?: string | null;
};

/** What one About read leaves behind: the country, and the links beside it. */
export type DeclaredCountryRead = {
  country: string | null;
  label: string | null;
  /** About-panel links, in the order YouTube lists them. Empty when unreadable. */
  links: string[];
  attempts: DeclaredCountryAttempt[];
};

function aboutUrls(channelId: string, _invidiousOrigin?: string | null): Array<{ source: string; url: string }> {
  // About moved out of InnerTube browse into the /about page engagement panel.
  // Invidious HTML does not embed aboutChannelViewModel — always use YouTube.
  //
  // `hl=en` is not cosmetic: YouTube prints the country as a *localized label*,
  // and the locale follows the requesting IP as much as `accept-language`. A
  // server in Europe received `"country":"États-Unis"`, which no English name
  // table can turn into `US` — every channel then looked country-less and was
  // dropped as "wrong country". Asking for English pins the label.
  void _invidiousOrigin;
  return [{ source: "youtube-about", url: `https://www.youtube.com/channel/${channelId}/about?hl=en` }];
}

async function fetchAboutOnce(
  url: string,
  source: string,
  fetchImpl: YouTubeFetch,
): Promise<{ country: string | null; label: string | null; links: string[]; attempt: DeclaredCountryAttempt }> {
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
      label: null,
      links: [],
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
      label: null,
      links: [],
      attempt: { source, status: response.status, ok: false, country: null },
    };
  }

  const html = response.text ? await response.text().catch(() => "") : "";
  const data = extractYtInitialData(html);
  if (!data) {
    return {
      country: null,
      label: null,
      links: [],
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

  const label = declaredCountryLabelFromBrowse(data);
  const country = label ? countryCodeFromName(label) : null;
  return {
    country,
    label,
    links: channelLinksFromAbout(data),
    attempt: {
      source,
      status: response.status,
      ok: true,
      country,
      label: label && !country ? label : null,
    },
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
): Promise<DeclaredCountryRead> {
  const attempts: DeclaredCountryAttempt[] = [];
  /* Kept even when the country is missing: the links are the reason the About
     page is worth reading at all, and a page that omits the country often still
     lists the channel's site. */
  let links: string[] = [];
  if (!channelId.startsWith("UC")) return { country: null, label: null, links, attempts };

  for (const target of aboutUrls(channelId, options?.invidiousOrigin)) {
    const first = await fetchAboutOnce(target.url, target.source, fetchImpl);
    attempts.push(first.attempt);
    if (first.links.length > 0) links = first.links;
    if (first.country) return { country: first.country, label: first.label, links, attempts };

    await new Promise<void>((resolve) => setTimeout(resolve, ABOUT_RETRY_GAP_MS));
    const second = await fetchAboutOnce(target.url, target.source, fetchImpl);
    attempts.push(second.attempt);
    if (second.links.length > 0) links = second.links;
    if (second.country) return { country: second.country, label: second.label, links, attempts };
  }

  // No code came back. Keep the label when YouTube printed one, so a missing
  // alias shows up as "Germany → ?" instead of a silent "no country".
  const printed = attempts.find((attempt) => attempt.label)?.label ?? null;
  return { country: null, label: printed, links, attempts };
}
