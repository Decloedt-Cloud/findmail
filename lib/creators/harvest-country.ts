/**
 * Which market a harvested channel belongs to, with the same two evidences the
 * matcher already uses (`matchesSearchCountry`): the country YouTube declares in
 * About, then the places the channel states in its own texts.
 *
 * About is scraped from youtube.com HTML, so on a server it can be unreachable
 * (consent wall, 429) or simply not filled in. Without the fallback a slice whose
 * About reads fail keeps nothing, whatever the query.
 *
 * The read is deliberately cheap: the description is already in hand, and the
 * upload titles come from one request. Comments — which `readSpokenLanguage`
 * also reads — are not exposed by Invidious, so they are not part of this path.
 */
import { readContentCountries, type PlaceText } from "@/lib/youtube/content-country";
import { matchesDeclaredCountry, type CatalogClient, type YouTubeChannel } from "@/lib/youtube/client";

/** Upload titles read for the fallback. One request, whatever the count. */
export const HARVEST_COUNTRY_TITLES = 20;

export type CountryVerdict = {
  ok: boolean;
  /** `declared` = About said so. `content` = the channel's own texts did. */
  evidence: "declared" | "content" | "none";
  declared: string | null;
  /** Countries the fallback read, sorted. Empty when About answered. */
  inferred: string[];
};

export async function resolveHarvestCountry(
  client: Pick<CatalogClient, "listUploads">,
  channel: Pick<YouTubeChannel, "country" | "description" | "uploadsPlaylistId">,
  country: string,
): Promise<CountryVerdict> {
  if (matchesDeclaredCountry(channel.country, [country])) {
    return { ok: true, evidence: "declared", declared: channel.country, inferred: [] };
  }

  const texts: PlaceText[] = [];
  if (channel.description.trim()) {
    texts.push({ title: "", description: channel.description, about: true });
  }
  if (channel.uploadsPlaylistId) {
    try {
      const uploads = await client.listUploads(channel.uploadsPlaylistId, HARVEST_COUNTRY_TITLES);
      for (const upload of uploads) {
        if (upload.title) texts.push({ title: upload.title, about: false });
      }
    } catch {
      /* A failed upload read is not a verdict: fall through to the description. */
    }
  }

  const read = readContentCountries(texts);
  const ok = read.countries.includes(country);
  return {
    ok,
    evidence: ok ? "content" : "none",
    declared: channel.country,
    inferred: read.countries,
  };
}
