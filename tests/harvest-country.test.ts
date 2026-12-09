import { describe, expect, it } from "vitest";
import { resolveHarvestCountry } from "@/lib/creators/harvest-country";

function channel(input: { country?: string | null; description?: string; uploadsPlaylistId?: string | null }) {
  return {
    country: input.country ?? null,
    description: input.description ?? "",
    uploadsPlaylistId: input.uploadsPlaylistId === undefined ? "iv:UCabc" : input.uploadsPlaylistId,
  };
}

describe("harvest country", () => {
  it("takes the declared country and reads no uploads", async () => {
    let reads = 0;
    const verdict = await resolveHarvestCountry(
      {
        listUploads: async () => {
          reads += 1;
          return [];
        },
      },
      channel({ country: "DE" }),
      "DE",
    );
    expect(verdict).toMatchObject({ ok: true, evidence: "declared", declared: "DE", inferred: [] });
    expect(reads).toBe(0);
  });

  it("places the channel from its description when About has no country", async () => {
    const verdict = await resolveHarvestCountry(
      { listUploads: async () => [] },
      channel({ country: null, description: "Streetwear from Berlin, new drops every Friday." }),
      "DE",
    );
    expect(verdict.ok).toBe(true);
    expect(verdict.evidence).toBe("content");
    expect(verdict.inferred).toContain("DE");
  });

  it("needs two mentions when only titles carry the place", async () => {
    const twoMentions = await resolveHarvestCountry(
      {
        listUploads: async () => [
          { videoId: "1", title: "Berlin street style", publishedAt: null },
          { videoId: "2", title: "Berlin outfit check", publishedAt: null },
        ],
      },
      channel({ country: null, description: "Streetwear." }),
      "DE",
    );
    expect(twoMentions.evidence).toBe("content");

    const oneMention = await resolveHarvestCountry(
      {
        listUploads: async () => [{ videoId: "1", title: "Berlin street style", publishedAt: null }],
      },
      channel({ country: null, description: "Streetwear." }),
      "DE",
    );
    expect(oneMention.ok).toBe(false);
    expect(oneMention.evidence).toBe("none");
  });

  it("overrides a different declared country with a stated place, like the matcher", async () => {
    const verdict = await resolveHarvestCountry(
      { listUploads: async () => [] },
      channel({ country: "US", description: "A Berlin-based label shipping worldwide." }),
      "DE",
    );
    expect(verdict.ok).toBe(true);
    expect(verdict.evidence).toBe("content");
    expect(verdict.declared).toBe("US");
  });

  it("rejects a channel whose texts place it elsewhere", async () => {
    const verdict = await resolveHarvestCountry(
      { listUploads: async () => [] },
      channel({ country: null, description: "Streetwear from Paris and Lyon." }),
      "DE",
    );
    expect(verdict.ok).toBe(false);
    expect(verdict.inferred).toContain("FR");
  });

  /* Through Invidious the declared country is empty on every channel and the
     search `region` does nothing, so a slice is local only by its wording. A
     French creator writes no place name — language is what is left. */
  describe("language evidence", () => {
    const frenchTitles = [
      { videoId: "1", title: "Comment réussir votre stratégie marketing", publishedAt: null },
      { videoId: "2", title: "Pourquoi votre business ne décolle pas", publishedAt: null },
    ];

    it("keeps a channel whose uploads are written in the market's language", async () => {
      const verdict = await resolveHarvestCountry(
        { listUploads: async () => frenchTitles },
        channel({ country: null, description: "Conseils pour entrepreneurs." }),
        "FR",
      );
      expect(verdict).toMatchObject({ ok: true, evidence: "language", language: "fr" });
    });

    it("rejects an English channel that a French query still returned", async () => {
      const verdict = await resolveHarvestCountry(
        {
          listUploads: async () => [
            { videoId: "1", title: "How to grow your business with this", publishedAt: null },
            { videoId: "2", title: "What your customers are about", publishedAt: null },
          ],
        },
        channel({ country: null, description: "Marketing tips." }),
        "FR",
      );
      expect(verdict.ok).toBe(false);
      expect(verdict.evidence).toBe("none");
    });

    it("needs a second title before trusting the language", async () => {
      const verdict = await resolveHarvestCountry(
        { listUploads: async () => [frenchTitles[0]] },
        channel({ country: null, description: "Conseils." }),
        "FR",
      );
      expect(verdict.ok).toBe(false);
      expect(verdict.language).toBeNull();
    });

    it("does not override a declared country with the titles' language", async () => {
      /* Seen in a measured FR slice: a Brazilian channel and a Canadian one were
         accepted as French because their uploads read as French. A declaration
         names a country; a title guess does not outrank it. */
      const brazilian = await resolveHarvestCountry(
        { listUploads: async () => frenchTitles },
        channel({ country: "BR", description: "Dicas de marketing." }),
        "FR",
      );
      expect(brazilian.ok).toBe(false);
      expect(brazilian.declared).toBe("BR");

      const canadian = await resolveHarvestCountry(
        { listUploads: async () => frenchTitles },
        channel({ country: "CA", description: "Marketing." }),
        "FR",
      );
      expect(canadian.ok).toBe(false);
    });

    it("accepts either language of a market that publishes in two", async () => {
      const dutch = await resolveHarvestCountry(
        {
          listUploads: async () => [
            { videoId: "1", title: "Waarom deze strategie niet werkt", publishedAt: null },
            { videoId: "2", title: "Voor wie het ook niet lukt", publishedAt: null },
          ],
        },
        channel({ country: null, description: "Ondernemen." }),
        "BE",
      );
      const french = await resolveHarvestCountry(
        { listUploads: async () => frenchTitles },
        channel({ country: null, description: "Entreprendre." }),
        "BE",
      );
      expect(dutch).toMatchObject({ ok: true, evidence: "language", language: "nl" });
      expect(french).toMatchObject({ ok: true, evidence: "language", language: "fr" });
    });

    it("does not override a stated place with the titles' language", async () => {
      /* Measured in an FR slice: `Olivier Clovis` — declared country empty, texts
         naming Switzerland, uploads reading as French. The title guess accepted it
         as French while the channel itself said CH. `readContentCountries` needs
         two mentions, so a country it returns is a statement, not a passing word. */
      const verdict = await resolveHarvestCountry(
        { listUploads: async () => frenchTitles },
        channel({ country: null, description: "Coach business, basé en Suisse depuis 2019." }),
        "FR",
      );
      expect(verdict.ok).toBe(false);
      expect(verdict.evidence).toBe("none");
      expect(verdict.inferred).toContain("CH");
    });

    it("still accepts when the texts state the market alongside another place", async () => {
      /* The place must be silent for language to decide — not merely accompanied. */
      const verdict = await resolveHarvestCountry(
        { listUploads: async () => frenchTitles },
        channel({ country: null, description: "J'accompagne les entrepreneurs depuis Genève et Paris." }),
        "FR",
      );
      expect(verdict).toMatchObject({ ok: true, evidence: "content" });
    });

    it("keeps the place as the stronger evidence when the texts state one", async () => {
      const verdict = await resolveHarvestCountry(
        { listUploads: async () => frenchTitles },
        channel({ country: null, description: "Une agence de marketing à Paris." }),
        "FR",
      );
      expect(verdict.evidence).toBe("content");
    });
  });
});
