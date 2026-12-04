import { describe, expect, it } from "vitest";
import { marketSearch, marketSearchLanguage } from "@/lib/youtube/market-aliases";
import { searchLanguage, searchQueries, searchTerms } from "@/lib/youtube/terms";

describe("market search aliases", () => {
  it("localizes the phrase in the market's own words", () => {
    expect(searchQueries("fashion", "IT")).toEqual(["fashion", "clothing", "moda"]);
    expect(searchQueries("fashion", "DE")).toEqual(["fashion", "clothing", "mode"]);
    expect(searchQueries("skincare", "ES")).toEqual(["skincare", "makeup", "beauty", "cuidado de la piel"]);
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
    /* A term the market writes the same way is not duplicated. */
    expect(searchTerms("streetwear", "IT")).toEqual(["streetwear"]);
  });

  it("boosts the language the market publishes in", () => {
    expect(marketSearchLanguage("DE")).toBe("de");
    expect(marketSearchLanguage("it")).toBe("it");
    expect(marketSearchLanguage("MA")).toBe("fr");
    expect(marketSearchLanguage("AE")).toBe("en");
    expect(marketSearchLanguage(null)).toBeUndefined();
  });

  it("carries both wordings where a market publishes in two languages", () => {
    expect(marketSearch("MA")?.aliases.cooking).toEqual(["cuisine", "طبخ"]);
    expect(marketSearch("AE")?.aliases.cooking).toEqual(["cooking", "طبخ"]);
    expect(marketSearch("BE")?.aliases.cooking).toEqual(["koken", "cuisine"]);
  });

  it("keeps the existing French catalog wording", () => {
    expect(searchQueries("Business", "FR")).toEqual(["Business", "entrepreneur", "entreprise", "entrepreneuriat"]);
    expect(searchQueries("skincare", "FR")).toEqual(["skincare", "makeup", "beauty", "beauté"]);
    expect(searchQueries("fintech", "FR")).toEqual(["fintech", "neobank", "open banking", "néobanque", "banque en ligne"]);
  });
});
