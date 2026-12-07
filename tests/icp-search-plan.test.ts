import { describe, expect, it } from "vitest";
import { icpSearchPasses } from "@/lib/icp/search-plan";

describe("icp search passes", () => {
  it("searches one market in its own wording and its own language", () => {
    const passes = icpSearchPasses({ concepts: ["personal finance"], countries: ["PT"] });
    expect(passes).toEqual([
      { country: "PT", language: "pt", phrases: ["finanças pessoais", "personal finance"] },
    ]);
  });

  it("never pairs a local phrase with another market's language", () => {
    const passes = icpSearchPasses({ concepts: ["fashion"], countries: ["DE", "IT"] });
    expect(passes.map((pass) => [pass.country, pass.language])).toEqual([
      ["DE", "de"],
      ["IT", "it"],
    ]);
    expect(passes[0].phrases).toContain("mode");
    expect(passes[1].phrases).toContain("moda");
  });

  it("keeps a market that has no alias table on the English concept", () => {
    const passes = icpSearchPasses({ concepts: ["fashion"], countries: ["JP"] });
    expect(passes).toEqual([
      { country: "JP", language: null, phrases: ["fashion"] },
    ]);
  });

  it("stands in a few markets for a whole continent", () => {
    const countries = ["FR", "DE", "GB", "ES", "IT", "NL", "PL", "BE", "PT", "SE"];
    expect(icpSearchPasses({ concepts: ["fashion"], countries })).toHaveLength(4);
  });

  it("searches worldwide in the brief language when no location was chosen", () => {
    const passes = icpSearchPasses({
      concepts: ["veterinary medicine"],
      countries: [],
      fallbackLanguage: "fr",
    });
    expect(passes).toEqual([
      { country: null, language: "fr", phrases: ["veterinary medicine"] },
    ]);
  });

  it("gives every concept its local wording before reaching the limit", () => {
    const passes = icpSearchPasses({
      concepts: ["skincare", "ingredients"],
      countries: ["FR"],
    });
    expect(passes[0].phrases).toEqual(["soin de la peau", "skincare", "ingredients"]);
  });

  it("drops empty and repeated concepts", () => {
    const passes = icpSearchPasses({
      concepts: ["  fashion  ", "FASHION", "", "|"],
      countries: ["FR"],
    });
    expect(passes[0].phrases).toEqual(["mode", "fashion"]);
  });

  it("returns nothing when the model produced no concept", () => {
    expect(icpSearchPasses({ concepts: ["", "  "], countries: ["FR"] })).toEqual([]);
  });
});
