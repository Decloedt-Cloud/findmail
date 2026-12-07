export type CsvField =
  | "channel_id"
  | "channel_name"
  | "channel_url"
  | "video_url"
  | "country"
  | "subscriber_count"
  | "website_url"
  | "email"
  | "instagram_url"
  | "twitter_url"
  | "tiktok_url"
  | "ignore";

/** French Excel exports use ";" and some tools use tabs. Pick whichever the header line uses most. */
export function detectDelimiter(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  let best = ",";
  let bestCount = 0;
  for (const delimiter of [",", ";", "\t"]) {
    const count = firstLine.split(delimiter).length - 1;
    if (count > bestCount) {
      best = delimiter;
      bestCount = count;
    }
  }
  return best;
}

export function parseCsv(input: string): string[][] {
  const text = input.replace(/^\uFEFF/, "");
  const delimiter = detectDelimiter(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += char;
      }
      continue;
    }
    if (char === '"') {
      inQuotes = true;
      continue;
    }
    if (char === delimiter) {
      row.push(cell);
      cell = "";
      continue;
    }
    if (char === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      continue;
    }
    if (char === "\r") continue;
    cell += char ?? "";
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((entry) => entry.some((value) => value.trim().length > 0));
}

export function sanitizeCsvCell(value: unknown): string {
  if (value == null) return "";
  const text = String(value);
  return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
}

export function encodeCsvCell(value: unknown): string {
  const safe = sanitizeCsvCell(value);
  if (/[",\n\r]/.test(safe)) return `"${safe.replaceAll('"', '""')}"`;
  return safe;
}

export function toCsv(headers: string[], rows: unknown[][]): string {
  const lines = [headers.map((header) => encodeCsvCell(header)).join(",")];
  for (const row of rows) {
    lines.push(row.map((cell) => encodeCsvCell(cell)).join(","));
  }
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

const HEADER_ALIASES: Record<string, CsvField> = {
  channel_id: "channel_id",
  channelid: "channel_id",
  youtube_channel_id: "channel_id",
  id: "channel_id",
  channel_name: "channel_name",
  channelname: "channel_name",
  name: "channel_name",
  title: "channel_name",
  channel_url: "channel_url",
  channelurl: "channel_url",
  url: "channel_url",
  video_url: "video_url",
  videourl: "video_url",
  video: "video_url",
  country: "country",
  country_code: "country",
  subscriber_count: "subscriber_count",
  subscribers: "subscriber_count",
  subscribercount: "subscriber_count",
  website_url: "website_url",
  website: "website_url",
  official_website: "website_url",
  email: "email",
  business_email: "email",
  contact_email: "email",
  instagram_url: "instagram_url",
  instagram: "instagram_url",
  twitter_url: "twitter_url",
  twitter: "twitter_url",
  x_url: "twitter_url",
  tiktok_url: "tiktok_url",
  tiktok: "tiktok_url",
  // French headers (accents are stripped before lookup, see normalizeHeader).
  chaine_youtube: "channel_url",
  chaine: "channel_url",
  createur: "channel_name",
  abonnes: "subscriber_count",
  abonnes_releves: "subscriber_count",
  email_professionnel_public: "email",
  site_web: "website_url",
  site: "website_url",
};

function normalizeHeader(header: string) {
  return header
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

export function suggestMapping(headers: string[]): Record<number, CsvField> {
  const mapping: Record<number, CsvField> = {};
  headers.forEach((header, index) => {
    const key = normalizeHeader(header);
    mapping[index] = HEADER_ALIASES[key] ?? "ignore";
  });
  return mapping;
}

export type ImportRow = {
  rowNumber: number;
  channelId: string | null;
  channelName: string | null;
  channelUrl: string | null;
  videoUrl: string | null;
  country: string | null;
  subscriberCount: number | null;
  websiteUrl: string | null;
  email: string | null;
  instagramUrl: string | null;
  twitterUrl: string | null;
  tiktokUrl: string | null;
};

export type ImportIssue = { rowNumber: number; message: string };

const SUBSCRIBER_SUFFIX: Record<string, number> = { k: 1_000, m: 1_000_000, b: 1_000_000_000 };
/** Signed 32-bit ceiling used by the creator subscriber column. */
const MAX_SUBSCRIBER_COUNT = 2_147_483_647;

/** Names that are not the English or French label Intl returns for the ISO code. */
const COUNTRY_ALIASES: Record<string, string> = {
  uae: "AE",
  uk: "GB",
  "great britain": "GB",
  britain: "GB",
  usa: "US",
  "u s": "US",
  "u s a": "US",
  russia: "RU",
  "south korea": "KR",
  "north korea": "KP",
  czechia: "CZ",
  "czech republic": "CZ",
  turkey: "TR",
  turkiye: "TR",
  vietnam: "VN",
  "viet nam": "VN",
  taiwan: "TW",
  "hong kong": "HK",
  macau: "MO",
  macao: "MO",
};

function countryKey(value: string) {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z]+/g, " ")
    .trim()
    .toLowerCase();
}

let countryNames: Map<string, string> | null = null;

function countryNameIndex() {
  if (countryNames) return countryNames;
  const map = new Map<string, string>();
  for (const locale of ["en", "fr"]) {
    const names = new Intl.DisplayNames([locale], { type: "region" });
    for (let first = 65; first <= 90; first += 1) {
      for (let second = 65; second <= 90; second += 1) {
        const code = String.fromCharCode(first, second);
        let label: string | undefined;
        try {
          label = names.of(code);
        } catch {
          continue;
        }
        if (!label || label.toUpperCase() === code) continue;
        map.set(countryKey(label), code);
      }
    }
  }
  for (const [label, code] of Object.entries(COUNTRY_ALIASES)) map.set(label, code);
  countryNames = map;
  return map;
}

/**
 * Keep a 2-letter code or a recognized country name. Anything else becomes empty
 * so the row still imports; YouTube can fill the country later.
 */
export function normalizeImportCountry(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const alias = countryNameIndex().get(countryKey(trimmed));
  if (/^[A-Za-z]{2}$/.test(trimmed)) {
    return alias ?? trimmed.toUpperCase();
  }
  return alias ?? null;
}

function parseLooseNumber(raw: string): number | null {
  let text = raw;
  if (text.startsWith("+")) text = text.slice(1);
  if (text.startsWith("-")) return null;
  const comma = text.lastIndexOf(",");
  const dot = text.lastIndexOf(".");
  if (comma !== -1 && dot !== -1) {
    text = comma > dot ? text.replaceAll(".", "").replace(",", ".") : text.replaceAll(",", "");
  } else if (comma !== -1) {
    const parts = text.split(",");
    const thousands = parts.slice(1).every((part) => part.length === 3);
    text = thousands ? parts.join("") : parts.length === 2 ? `${parts[0]}.${parts[1]}` : text.replaceAll(",", "");
  } else if (dot !== -1) {
    const parts = text.split(".");
    if (parts.length > 2 && parts.slice(1).every((part) => part.length === 3)) text = parts.join("");
  }
  if (!/^\d+(\.\d+)?$/.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

/** Plain numbers, grouped digits, and K/M/B suffixes. No minimum. Unreadable values are left empty. */
export function parseSubscriberCount(raw: string): number | null {
  const compact = raw.trim().replace(/[\s\u00a0]+/g, "").replace(/\+$/, "");
  if (!compact) return null;
  const match = compact.match(/^([+-]?\d[\d.,]*)([kmb])?$/i);
  if (!match) return null;
  const numeric = parseLooseNumber(match[1] ?? "");
  if (numeric == null || numeric < 0) return null;
  const suffix = (match[2] ?? "").toLowerCase();
  const value = Math.round(numeric * (SUBSCRIBER_SUFFIX[suffix] ?? 1));
  if (!Number.isSafeInteger(value) || value > MAX_SUBSCRIBER_COUNT) return null;
  return value;
}

export function mapImportRows(table: string[][], mapping: Record<number, CsvField>) {
  const [header, ...body] = table;
  if (!header || header.length === 0) {
    return { rows: [] as ImportRow[], errors: [{ rowNumber: 1, message: "The CSV file has no header row" }] };
  }
  const rows: ImportRow[] = [];
  const errors: ImportIssue[] = [];
  body.forEach((cells, index) => {
    const rowNumber = index + 2;
    const read = (field: CsvField) => {
      const position = Object.entries(mapping).find(([, value]) => value === field)?.[0];
      if (position == null) return "";
      return (cells[Number(position)] ?? "").trim();
    };
    const email = read("email").toLowerCase();
    rows.push({
      rowNumber,
      channelId: read("channel_id") || null,
      channelName: read("channel_name") || null,
      channelUrl: read("channel_url") || null,
      videoUrl: read("video_url") || null,
      country: normalizeImportCountry(read("country")),
      subscriberCount: parseSubscriberCount(read("subscriber_count")),
      websiteUrl: read("website_url") || null,
      email: email || null,
      instagramUrl: read("instagram_url") || null,
      twitterUrl: read("twitter_url") || null,
      tiktokUrl: read("tiktok_url") || null,
    });
  });
  return { rows, errors };
}

export function findInFileDuplicates(rows: ImportRow[]) {
  const seen = new Map<string, number>();
  const duplicates: ImportIssue[] = [];
  for (const row of rows) {
    if (!row.channelId) continue;
    const previous = seen.get(row.channelId);
    if (previous) {
      duplicates.push({
        rowNumber: row.rowNumber,
        message: `Channel ${row.channelId} is repeated from row ${previous}`,
      });
    } else {
      seen.set(row.channelId, row.rowNumber);
    }
  }
  return duplicates;
}
