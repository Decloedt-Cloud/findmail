import { describe, expect, it } from "vitest";
import { DISCOVERY_DOMAINS } from "@/lib/discovery-catalog";
import { MARKET_SEARCH, marketSearch, marketSearchLanguage, marketSearchLanguages } from "@/lib/youtube/market-aliases";
import { searchLanguage, searchQueries, searchTerms } from "@/lib/youtube/terms";

describe("market search aliases", () => {
  it("localizes the phrase in the market's own words", () => {
    expect(searchQueries("fashion", "IT")).toEqual(["fashion", "clothing", "moda"]);
    expect(searchQueries("fashion", "DE")).toEqual(["fashion", "clothing", "mode"]);
    expect(searchQueries("personal finance", "PT")).toEqual(["personal finance", "finanças pessoais"]);
    expect(searchQueries("artificial intelligence", "PL")).toEqual([
      "artificial intelligence",
      "sztuczna inteligencja",
    ]);
  });

  it("keeps the English phrase for an English market", () => {
    expect(searchQueries("fashion", "US")).toEqual(["fashion", "clothing"]);
    expect(searchQueries("fashion", "GB")).toEqual(["fashion", "clothing"]);
    expect(marketSearch("GB")).toBeNull();
  });

  it("falls back to the English phrase for a market the taxonomy does not list", () => {
    expect(searchQueries("fashion", "JP")).toEqual(["fashion", "clothing"]);
    expect(searchLanguage("JP")).toBeUndefined();
  });

  it("spends search calls on the local wording first", () => {
    expect(searchTerms("fashion", "DE")).toEqual(["mode", "fashion", "clothing"]);
    expect(searchTerms("fashion", "US")).toEqual(["fashion", "clothing"]);
    expect(searchTerms("streetwear", "PT")).toEqual(["moda streetwear", "streetwear masculino", "streetwear"]);
  });

  /* A slice used to send the bare English word to every market. YouTube only
     *favours* `regionCode`, so the answer was the global catalog and the country
     gate dropped most of it — 71% of one marketing sweep. The local wording is
     the fix: a creator titles a video in their own language. Each market carries
     several, and `harvestSearchPlan` searches them all. */
  it("searches a niche in the market's own words, not the English word", () => {
    const french = searchTerms("marketing", "FR");
    expect(french.slice(0, 3)).toEqual([
      "marketing digital",
      "stratégie marketing",
      "community management",
    ]);
    /* The French wordings come first; the English word closes the list so it is
       still searched — it is what surfaces French creators titling in English. */
    expect(french.at(-1)).toBe("marketing");
    expect(searchTerms("marketing", "DE")[0]).toBe("online marketing");
    expect(searchTerms("marketing", "IT")[0]).toBe("marketing digitale");
    expect(searchTerms("marketing", "PL")[0]).toBe("marketing cyfrowy");
    /* A market that publishes in English keeps the word it already uses. */
    expect(searchTerms("marketing", "US")).toEqual(["marketing"]);
  });

  it("boosts the language the market publishes in", () => {
    expect(marketSearchLanguage("DE")).toBe("de");
    expect(marketSearchLanguage("it")).toBe("it");
    expect(marketSearchLanguage("MA")).toBe("fr");
    expect(marketSearchLanguage("AE")).toBe("en");
    expect(marketSearchLanguage(null)).toBeUndefined();
  });

  /* Which channels belong to a market is a different question from which wording
     to search: US and GB have no search entry at all, yet their creators write in
     English, and a Belgian channel may be Dutch or French. */
  it("names the languages a market's creators publish in", () => {
    expect(marketSearchLanguages("FR")).toEqual(["fr"]);
    expect(marketSearchLanguages("be")).toEqual(["nl", "fr"]);
    expect(marketSearchLanguages("MA")).toEqual(["fr", "ar"]);
    expect(marketSearchLanguages("US")).toEqual(["en"]);
    expect(marketSearchLanguages("GB")).toEqual(["en"]);
    expect(marketSearchLanguages("JP")).toEqual([]);
    expect(marketSearchLanguages(null)).toEqual([]);
  });

  it("carries both wordings where a market publishes in two languages", () => {
    expect(marketSearch("MA")?.aliases.cooking).toEqual(["cuisine", "طبخ"]);
    expect(marketSearch("BE")?.aliases.cooking).toEqual(["koken", "cuisine"]);
  });

  it("keeps the existing French catalog wording", () => {
    expect(searchQueries("Business", "FR")).toEqual(["Business", "entrepreneur", "entreprise", "entrepreneuriat"]);
    expect(searchQueries("skincare", "FR")).toEqual(["skincare", "makeup", "beauty", "soin de la peau", "beauté"]);
    expect(searchQueries("fintech", "FR")).toEqual(["fintech", "neobank", "open banking", "néobanque", "banque en ligne"]);
  });

  it("answers every domain query the harvest can ask, in every localized market", () => {
    const gaps: string[] = [];
    for (const [market, table] of Object.entries(MARKET_SEARCH)) {
      if (table.english) continue;
      const local = new Set([...Object.keys(table.aliases), ...(table.shared ?? [])]);
      for (const domain of DISCOVERY_DOMAINS) {
        if (!local.has(domain.query.toLowerCase())) gaps.push(`${market} · ${domain.query}`);
      }
    }
    /* A query in neither list would be searched in English in a market that does
       not publish in English — the exact reason an IT or PT slice came back with
       US channels. */
    expect(gaps).toEqual([]);
  });
});
