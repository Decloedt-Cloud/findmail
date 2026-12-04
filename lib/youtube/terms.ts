import { marketKeywords, marketSearch } from "@/lib/youtube/market-aliases";

const STOP_WORDS = new Set([
  "et", "and", "de", "the", "des", "du", "la", "le", "les", "un", "une",
  "of", "for", "a", "an", "ou", "or", "en", "au", "aux", "d", "l", "y",
  "à", "with", "pour", "sur", "dans", "in", "on", "to",
]);

const QUERY_ALIASES: Record<string, string[]> = {
  fashion: ["clothing"],
  beauty: ["skincare", "makeup"],
  skincare: ["makeup", "beauty"],
  software: ["saas"],
  food: ["cooking"],
  wellness: ["health"],
  fitness: ["workout"],
  "home decor": ["interior"],
  travel: ["tourism"],
  finance: ["investing"],
  fintech: ["neobank", "open banking"],
  gaming: ["gamer"],
  cars: ["automotive"],
  pets: ["animals"],
  ecommerce: ["online store"],
  nonprofit: ["charity"],
  "real estate": ["property"],
  crypto: ["blockchain"],
  photography: ["photographer"],
  music: ["musician"],
  diy: ["crafts"],
  sustainability: ["environment"],
};

export function matchTerms(keyword: string) {
  const trimmed = keyword.trim();
  if (!trimmed) return [];
  const words = trimmed.split(/\s+/).filter(Boolean);
  const useful = words.filter((word) => !STOP_WORDS.has(word.toLowerCase()));
  if (useful.length === 0) return [trimmed];
  if (useful.length < words.length) return useful;
  return [trimmed];
}

export function searchQueries(keyword: string, country: string) {
  const queries = [...matchTerms(keyword)];
  /* Local wording first: a slice in Italy should not spend its search calls on
     an English phrase YouTube answers with US/UK channels. */
  const market = marketSearch(country);
  for (const base of [...queries]) {
    const key = base.toLowerCase();
    const aliases = [
      ...(QUERY_ALIASES[key] ?? []),
      ...(market?.aliases[key] ?? []),
      ...marketKeywords(country, key),
    ];
    for (const alias of aliases) {
      if (!queries.some((query) => query.toLowerCase() === alias.toLowerCase())) queries.push(alias);
    }
  }
  return queries;
}

export function reuseLimit(maxResults: number) {
  return Math.floor(Math.max(0, maxResults) / 2);
}

/**
 * The calls a slice should spend, in order: the market's own wording first (the
 * English phrase answers with US/UK channels), then the English phrase, then the
 * English aliases. Deduplicated case-insensitively.
 */
export function searchTerms(keyword: string, country: string): string[] {
  const ordered: string[] = [];
  const push = (value: string) => {
    const term = value.trim();
    if (!term) return;
    if (ordered.some((seen) => seen.toLowerCase() === term.toLowerCase())) return;
    ordered.push(term);
  };
  const key = keyword.trim().toLowerCase();
  for (const term of marketSearch(country)?.aliases[key] ?? []) push(term);
  for (const term of marketKeywords(country, key)) push(term);
  for (const term of searchQueries(keyword, country)) push(term);
  return ordered;
}

/** relevanceLanguage the market publishes in, when the taxonomy knows it. */
export function searchLanguage(country: string | null | undefined): string | undefined {
  return marketSearch(country)?.language;
}
