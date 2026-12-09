import { describe, expect, it } from "vitest";
import { catalogCreatorIds, catalogQueryText, languageReuseFilter, rankChannelsForModel, sharesAdvertiserTopic } from "@/lib/icp/reuse";
import { LANGUAGE_READ_VERSION } from "@/lib/youtube/spoken-language";

describe("catalogQueryText", () => {
  it("searches the advertiser domain, not the video brief", () => {
    const text = catalogQueryText({
      taxonomyVersion: 1,
      path: "business/marketing/general",
      label: "Marketing",
      evidence: ["Brands buy creator campaigns."],
      confidence: 0.9,
      model: "deepseek-chat",
      classifiedAt: "2026-12-01T00:00:00.000Z",
    });
    expect(text).toContain("Marketing");
    expect(text).toContain("business marketing general");
    expect(text).not.toContain("hook");
  });
});

describe("catalogCreatorIds", () => {
  it("keeps the model choice when it selected channels", () => {
    expect(catalogCreatorIds(["a", "b"], 2)).toEqual(["a", "b"]);
  });

  it("keeps none when the domain model rejected every channel", () => {
    expect(catalogCreatorIds([], 2)).toEqual([]);
  });
});

describe("sharesAdvertiserTopic", () => {
  it("keeps a channel that talks about the site topic", () => {
    expect(
      sharesAdvertiserTopic(
        "veterinary clinics managing patient records",
        "Veterinary medicine for clinic owners and their patients",
      ),
    ).toBe(true);
  });

  it("rejects a channel whose only shared words are generic", () => {
    expect(
      sharesAdvertiserTopic(
        "veterinary clinics managing patient records",
        "Best lifestyle videos and business marketing tips",
      ),
    ).toBe(false);
  });
});

describe("rankChannelsForModel", () => {
  it("puts the closest topic first and drops a channel that does not share it", () => {
    const ranked = rankChannelsForModel(
      "veterinary clinics managing patient records",
      [
        { id: "off", topic: "Best lifestyle videos and business marketing tips" },
        { id: "near", topic: "clinic patient care" },
        { id: "close", topic: "Veterinary clinics and patient records" },
      ],
      (channel) => channel.topic,
      40,
    );
    expect(ranked.map((channel) => channel.id)).toEqual(["close", "near"]);
  });

  it("sends only as many channels as the model call can read", () => {
    const channels = Array.from({ length: 5 }, (_, index) => ({
      id: String(index),
      topic: "veterinary clinics and patient records",
    }));
    expect(rankChannelsForModel("veterinary patient records", channels, (channel) => channel.topic, 2)).toHaveLength(2);
  });
});

describe("languageReuseFilter", () => {
  it("does not filter when no language was chosen", () => {
    expect(languageReuseFilter([])).toBeNull();
    expect(languageReuseFilter(["", "  "])).toBeNull();
  });

  it("keeps a regional variant and leaves a channel with no language for a YouTube read", () => {
    expect(languageReuseFilter(["en", "EN"])).toEqual({
      OR: [
        { language: { equals: "en", mode: "insensitive" } },
        { language: { startsWith: "en,", mode: "insensitive" } },
        { language: { endsWith: ",en", mode: "insensitive" } },
        { language: { contains: ",en,", mode: "insensitive" } },
        { language: { startsWith: "en-", mode: "insensitive" } },
        { language: { contains: ",en-", mode: "insensitive" } },
        { languageCheckedAt: null },
        { languageReadVersion: { lt: LANGUAGE_READ_VERSION } },
      ],
    });
  });

  it("keeps only a current read when the catalog must not call YouTube", () => {
    expect(languageReuseFilter(["fr"], { settled: true })).toEqual({
      AND: [
        {
          OR: [
            { language: { equals: "fr", mode: "insensitive" } },
            { language: { startsWith: "fr,", mode: "insensitive" } },
            { language: { endsWith: ",fr", mode: "insensitive" } },
            { language: { contains: ",fr,", mode: "insensitive" } },
            { language: { startsWith: "fr-", mode: "insensitive" } },
            { language: { contains: ",fr-", mode: "insensitive" } },
          ],
        },
        { languageCheckedAt: { not: null } },
        { languageReadVersion: { gte: LANGUAGE_READ_VERSION } },
      ],
    });
  });
});
