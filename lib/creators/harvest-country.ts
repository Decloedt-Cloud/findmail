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
 *
 * ## Why language is a country evidence
 *
 * Through Invidious the declared country comes back empty on *every* channel:
 * ten out of ten in a measured run, and `region` on the search endpoint is a
 * no-op on the instance (a French region and no region return the same twenty
 * rows in the same order). So a slice can only be made local by its query
 * wording, and `matchesDeclaredCountry` can never pass.
 *
 * What is left is the place names in the texts — and a French marketing creator
 * writes "je vous aide à développer votre business", which states no place. Those
 * channels were rejected as "wrong country" while being exactly the right ones.
 *
 * The titles already fetched answer it without another request: a channel whose
 * uploads are written in the market's language belongs to that market. It also
 * weakens the noise a no-op region lets in — a French slice asks in French and
 * still receives English-language channels, which this now rejects.
 */
import { readContentCountries, type PlaceText } from "@/lib/youtube/content-country";
import { matchesDeclaredCountry, type CatalogClient, type YouTubeChannel } from "@/lib/youtube/client";
import { marketSearchLanguages } from "@/lib/youtube/market-aliases";
import { videoSpokenLanguage } from "@/lib/youtube/spoken-language";

/** Upload titles read for the fallback. One request, whatever the count. */
export const HARVEST_COUNTRY_TITLES = 20;

/**
 * Texts that must carry the market's language before the channel counts as one
 * of its creators. One title can contain a borrowed phrase; two is a habit.
 */
export const HARVEST_LANGUAGE_TEXTS = 2;

export type CountryVerdict = {
  ok: boolean;
  /** `declared` = About said so. `content` = the channel's own texts did.
   *  `language` = its uploads are written in the market's language. */
  evidence: "declared" | "content" | "language" | "none";
  declared: string | null;
  /** Countries the fallback read, sorted. Empty when About answered. */
  inferred: string[];
  /** The market language the titles carried, when `evidence` is `language`. */
  language: string | null;
};

/** The first market language the texts are written in, once enough of them agree. */
function languageOf(texts: readonly PlaceText[], wanted: readonly string[]): string | null {
  if (wanted.length === 0) return null;
  const counts = new Map<string, number>();
  for (const text of texts) {
    /* Titles carry the signal; a description is one long text and would vote once
       for a channel that merely translated its blurb. */
    if (!text.title.trim()) continue;
    const code = videoSpokenLanguage({ title: text.title });
    if (!code) continue;
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  for (const code of wanted) {
    if ((counts.get(code) ?? 0) >= HARVEST_LANGUAGE_TEXTS) return code;
  }
  return null;
}

export async function resolveHarvestCountry(
  client: Pick<CatalogClient, "listUploads">,
  channel: Pick<YouTubeChannel, "country" | "description" | "uploadsPlaylistId">,
  country: string,
): Promise<CountryVerdict> {
  if (matchesDeclaredCountry(channel.country, [country])) {
    return { ok: true, evidence: "declared", declared: channel.country, inferred: [], language: null };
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
  if (read.countries.includes(country)) {
    return { ok: true, evidence: "content", declared: channel.country, inferred: read.countries, language: null };
  }

  /* Language is the weakest evidence and the easiest to be wrong about. In a
     measured slice it accepted a Brazilian channel ("1Soalheiro") and a Canadian
     one ("La Presse") as French creators, because their titles happened to read
     as French. A declaration that names another country outranks a title guess:
     language only stands in for an About tab that is empty or unreadable.

     The same holds for a place the texts state. A second measured case — declared
     country empty, uploads reading as French, texts naming Switzerland
     (`Olivier Clovis`, inferred `["CH"]`) — was accepted as French by the title
     guess while the channel itself said Switzerland. `readContentCountries` needs
     two mentions before it calls a place, so a country it returns is a statement
     the channel keeps making, not a passing word. A market asked as `FR` means
     France: a channel that places itself elsewhere is not that market, and
     language must not overrule it. Language answers "no country stated at all",
     never "a country stated, but not ours". */
  if (!(channel.country ?? "").trim() && read.countries.length === 0) {
    const language = languageOf(texts, marketSearchLanguages(country));
    if (language) {
      return { ok: true, evidence: "language", declared: channel.country, inferred: read.countries, language };
    }
  }
  return { ok: false, evidence: "none", declared: channel.country, inferred: read.countries, language: null };
}
