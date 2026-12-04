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
});
