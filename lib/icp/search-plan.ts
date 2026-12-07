import { regionSearchCodes } from "@/lib/icp/audience";
import { marketAliases, marketKeywords, marketSearchLanguage } from "@/lib/youtube/market-aliases";

/**
 * A YouTube search pass is one **market**, not one language.
 *
 * YouTube matches the words of the query; `relevanceLanguage` only nudges the
 * ranking. Spreading four phrases over sixteen language codes — the old ICP
 * behaviour — paired a Spanish phrase with `relevanceLanguage: fr`, so the
 * channels that came back spoke neither. A pass below carries the wording one
 * market actually writes in its titles, together with the language that wording
 * is written in. It is the unit Discover and the nightly harvest already search
 * with (`lib/youtube/market-aliases.ts`).
 */
export type IcpSearchPass = {
  /** `regionCode` for the Data API; null searches worldwide. */
  country: string | null;
  /** `relevanceLanguage` for the Data API; null lets YouTube decide. */
  language: string | null;
  /** Market wording first, then the English concept. */
  phrases: string[];
};

/** Markets that stand in for one continent — YouTube searches one country at a time. */
const MARKET_PASS_LIMIT = 4;
/** Calls per pass: four markets stay inside the run's search budget. */
const PHRASE_LIMIT = 4;
/** Local wordings one concept may contribute before the next concept is read. */
const LOCAL_TERMS_PER_CONCEPT = 1;

function cleanConcept(value: string): string {
  return value.replace(/\|/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
}

/** Canonical concepts, in order, without an empty or repeated entry. */
function uniqueConcepts(concepts: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const concept of concepts) {
    const clean = cleanConcept(concept);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

/**
 * The calls one market should spend.
 *
 * The market's own wording comes first — YouTube answers an English phrase with
 * US/UK channels — then the canonical concept, so a market whose alias table
 * knows nothing about this concept still searches it. Two local aliases alone
 * would drop the concept itself, which is never what the brief asked for.
 */
function marketPhrases(concepts: readonly string[], country: string): string[] {
  const seen = new Set<string>();
  const phrases: string[] = [];
  const push = (value: string) => {
    const term = value.replace(/\s+/g, " ").trim();
    const key = term.toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    phrases.push(term.slice(0, 160));
  };
  for (const concept of concepts) {
    const local = [
      ...marketAliases(country, concept),
      ...marketKeywords(country, concept),
    ].slice(0, LOCAL_TERMS_PER_CONCEPT);
    for (const term of local) push(term);
    push(concept);
    if (phrases.length >= PHRASE_LIMIT) return phrases.slice(0, PHRASE_LIMIT);
  }
  return phrases;
}

/**
 * One pass per requested market, each with that market's language.
 *
 * With no location on the brief there is no market to read a language from: the
 * concepts are already canonical, so a single worldwide pass is searched and the
 * brief's own language is used as the hint. Nothing is guessed per phrase.
 */
export function icpSearchPasses(input: {
  /** Canonical English concepts: the taxonomy query first, then the model's subdomains. */
  concepts: readonly string[];
  /** Requested markets. Empty means the brief picked no location. */
  countries?: readonly string[];
  /** `relevanceLanguage` when there is no market to read it from. */
  fallbackLanguage?: string | null;
}): IcpSearchPass[] {
  const concepts = uniqueConcepts(input.concepts);
  if (concepts.length === 0) return [];

  const markets = regionSearchCodes([...(input.countries ?? [])], MARKET_PASS_LIMIT);
  if (markets.length === 0) {
    const phrases = marketPhrases(concepts, "");
    return phrases.length
      ? [{ country: null, language: input.fallbackLanguage ?? null, phrases }]
      : [];
  }

  const passes: IcpSearchPass[] = [];
  for (const country of markets) {
    const phrases = marketPhrases(concepts, country);
    if (phrases.length === 0) continue;
    passes.push({
      country,
      language: marketSearchLanguage(country) ?? input.fallbackLanguage ?? null,
      phrases,
    });
  }
  return passes;
}
