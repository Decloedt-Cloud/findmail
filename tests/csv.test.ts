import { describe, expect, it } from "vitest";
import { findInFileDuplicates, mapImportRows, normalizeImportCountry, parseCsv, parseSubscriberCount, suggestMapping, toCsv } from "@/lib/csv";
import { exportCells } from "@/lib/jobs/export";

describe("csv import", () => {
  it("reads semicolon-separated exports from French Excel", () => {
    const table = parseCsv("Créateur;Chaîne YouTube;Abonnés relevés\nAda;https://www.youtube.com/@ada;1200\n");
    expect(table[0]).toEqual(["Créateur", "Chaîne YouTube", "Abonnés relevés"]);
    const mapped = mapImportRows(table, suggestMapping(table[0] ?? []));
    expect(mapped.rows[0]?.channelUrl).toBe("https://www.youtube.com/@ada");
    expect(mapped.rows[0]?.subscriberCount).toBe(1200);
  });

  it("maps French spreadsheet headers to import fields", () => {
    const table = parseCsv("Créateur,Chaîne YouTube,Abonnés relevés,Email professionnel public,Pays / implantation\nFrenchHardware,https://www.youtube.com/@frhardware,878000,contact@example.fr,Belgique\n");
    const mapping = suggestMapping(table[0] ?? []);
    expect(Object.values(mapping)).toContain("channel_url");
    const mapped = mapImportRows(table, mapping);
    expect(mapped.rows[0]?.channelName).toBe("FrenchHardware");
    expect(mapped.rows[0]?.channelUrl).toBe("https://www.youtube.com/@frhardware");
    expect(mapped.rows[0]?.subscriberCount).toBe(878000);
    expect(mapped.rows[0]?.email).toBe("contact@example.fr");
    // "Pays / implantation" is not a country column, so the name stays unmapped.
    expect(mapped.rows[0]?.country).toBeNull();
  });

  it("reads the contact columns the ICP build writes", () => {
    /* The build crawls each channel before writing the row, so the import can
       store the contact without a second crawl. */
    const table = parseCsv(
      "channel_id,channel_name,channel_url,country,subscriber_count,email,website_url,instagram_url,twitter_url,tiktok_url\n" +
        "UC1,Ada,https://www.youtube.com/@ada,FR,42000,hello@ada.fr,https://ada.fr,https://instagram.com/ada,https://twitter.com/ada,https://tiktok.com/@ada\n",
    );
    const mapped = mapImportRows(table, suggestMapping(table[0] ?? []));
    expect(mapped.rows[0]).toMatchObject({
      email: "hello@ada.fr",
      websiteUrl: "https://ada.fr",
      instagramUrl: "https://instagram.com/ada",
      twitterUrl: "https://twitter.com/ada",
      tiktokUrl: "https://tiktok.com/@ada",
    });
  });

  it("maps flexible headers and reports duplicate channel ids", () => {    const table = parseCsv("Channel Name,Subscribers,Email\nAda,1000,ada@brand.com\n");
    const mapping = suggestMapping(table[0] ?? []);
    const mapped = mapImportRows(table, mapping);
    expect(mapped.rows[0]?.channelName).toBe("Ada");
    expect(mapped.rows[0]?.subscriberCount).toBe(1000);
    expect(mapped.rows[0]?.email).toBe("ada@brand.com");
    const duplicates = findInFileDuplicates([
      { ...mapped.rows[0]!, channelId: "UC1234567890123456789012" },
      { ...mapped.rows[0]!, rowNumber: 3, channelId: "UC1234567890123456789012" },
    ]);
    expect(duplicates).toHaveLength(1);
  });

  it("accepts subscriber shorthand and leaves an unreadable count empty", () => {
    expect(parseSubscriberCount("500")).toBe(500);
    expect(parseSubscriberCount("1,460,000")).toBe(1_460_000);
    expect(parseSubscriberCount("1.46M")).toBe(1_460_000);
    expect(parseSubscriberCount("12.2K")).toBe(12_200);
    expect(parseSubscriberCount("1 460 000")).toBe(1_460_000);
    expect(parseSubscriberCount("nope")).toBeNull();
    const mapped = mapImportRows(
      [
        ["subscriber_count", "country", "email"],
        ["1.46M", "Saudi Arabia", "ada@brand.test"],
        ["nope", "not a country", "ada@brand.test"],
        ["", "", "ada@brand.test"],
      ],
      { 0: "subscriber_count", 1: "country", 2: "email" },
    );
    expect(mapped.errors).toEqual([]);
    expect(mapped.rows.map((row) => [row.subscriberCount, row.country])).toEqual([
      [1_460_000, "SA"],
      [null, null],
      [null, null],
    ]);
  });

  it("keeps a recognized country and ignores an unrecognized one", () => {
    expect(normalizeImportCountry("sa")).toBe("SA");
    expect(normalizeImportCountry("Belgique")).toBe("BE");
    expect(normalizeImportCountry("UAE")).toBe("AE");
    expect(normalizeImportCountry("")).toBeNull();
    expect(normalizeImportCountry("somewhere")).toBeNull();
  });
});

describe("csv export", () => {
  it("escapes commas, quotes, unicode, and formula characters", () => {
    const csv = toCsv(
      ["channel_name", "business_email"],
      [["=HYPERLINK(\"x\")", "ada, \"lead\"@brand.com"], ["Émile", "hello@brand.com"]],
    );
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
    expect(csv).toContain(`"ada, ""lead""@brand.com"`);
    expect(csv).toContain("Émile");
  });

  it("leaves hidden subscriber counts blank", () => {
    const cells = exportCells(
      {
        channelName: "Ada",
        youtubeChannelId: "UC1",
        channelUrl: "https://www.youtube.com/channel/UC1",
        country: null,
        subscriberCount: null,
        subscriberVisibility: "HIDDEN",
        officialWebsiteUrl: null,
        emailSearchStatus: "NOT_FOUND",
      },
      null,
    );
    expect(cells).toHaveLength(15);
    expect(cells[0]).toBe("Ada");
    expect(cells[1]).toBe("");
    expect(cells[3]).toBe("");
    expect(cells[5]).toBe("");
    expect(cells[6]).toBe("");
  });

  it("matches the YouTube Email Finder column order", () => {
    const cells = exportCells(
      {
        channelName: "Linus Tech Tips",
        youtubeChannelId: "UC1",
        channelUrl: "https://www.youtube.com/@LinusTechTips",
        country: "CA",
        subscriberCount: 16900000,
        subscriberVisibility: "PUBLIC",
        officialWebsiteUrl: "https://www.lttstore.com/",
        emailSearchStatus: "FOUND",
        channelHandle: "@LinusTechTips",
        averageViews: 1791499,
        lastActiveAt: "2026-10-12T17:25:25.000Z",
        instagramUrl: null,
        twitterUrl: null,
        tiktokUrl: null,
        matchedVideoTitle: "THE NEW GeForce",
        matchedVideoUrl: "https://www.youtube.com/watch?v=abc",
        matchedVideoViews: 1200000,
        matchedVideoPublishedAt: "2026-10-12T17:25:25.000Z",
      },
      {
        emailAddress: "partnerships@linusmediagroup.com",
        verificationStatus: "SYNTAX_VALID",
        sourceUrl: "https://www.youtube.com/@LinusTechTips",
        discoveredAt: new Date("2026-10-13T00:00:00.000Z"),
      },
    );
    expect(cells).toEqual([
      "Linus Tech Tips",
      "LinusTechTips",
      "https://www.youtube.com/@LinusTechTips",
      16900000,
      1791499,
      "partnerships@linusmediagroup.com",
      "https://www.lttstore.com/",
      "",
      "",
      "",
      "2026-10-12T17:25:25+00:00",
      "THE NEW GeForce",
      "https://www.youtube.com/watch?v=abc",
      1200000,
      "2026-10-12T17:25:25+00:00",
    ]);
  });
});
