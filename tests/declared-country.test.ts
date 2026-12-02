import { describe, expect, it } from "vitest";
import type { YouTubeFetch } from "@/lib/youtube/client";
import { countryCodeFromName, declaredCountryFromBrowse } from "@/lib/youtube/declared-country";
import { createInvidiousClient } from "@/lib/youtube/invidious";

describe("declared country", () => {
  it("maps the About tab label to an ISO code", () => {
    expect(countryCodeFromName("France")).toBe("FR");
    expect(countryCodeFromName("United States")).toBe("US");
    expect(countryCodeFromName("fr")).toBe("FR");
    expect(countryCodeFromName("Not a country")).toBeNull();
  });

  it("reads the country only from the About renderer", () => {
    expect(declaredCountryFromBrowse({
      contents: {
        channelAboutFullMetadataRenderer: { country: { simpleText: "France" } },
      },
      other: { country: "Germany" },
    })).toBe("FR");
    expect(declaredCountryFromBrowse({
      aboutChannelViewModel: { country: "United States" },
    })).toBe("US");
    expect(declaredCountryFromBrowse({
      aboutChannelViewModel: {
        metadataRows: [{ title: { content: "Country" }, contents: [{ content: "Spain" }] }],
      },
    })).toBe("ES");
    expect(declaredCountryFromBrowse({ country: "France" })).toBeNull();
  });

  it("stores the About country on an Invidious channel and leaves it empty when the read fails", async () => {
    const fetchImpl: YouTubeFetch = async (url) => {
      const path = new URL(url).pathname;
      if (path === "/api/v1/channels/UCada") {
        return { ok: true, status: 200, json: async () => ({ author: "Ada", authorId: "UCada", subCount: 12000 }) };
      }
      if (path === "/youtubei/v1/browse") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ aboutChannelViewModel: { country: "France" } }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const client = createInvidiousClient("https://invidious.example", fetchImpl);
    const [channel] = await client.listChannels(["UCada"]);
    expect(channel?.country).toBe("FR");

    const offline: YouTubeFetch = async (url) => {
      const path = new URL(url).pathname;
      if (path.startsWith("/api/v1/channels/")) {
        return { ok: true, status: 200, json: async () => ({ author: "Ada", authorId: "UCada", subCount: 12000 }) };
      }
      return { ok: false, status: 429, json: async () => ({}) };
    };
    const [missing] = await createInvidiousClient("https://invidious.example", offline).listChannels(["UCada"]);
    expect(missing?.country).toBeNull();
  });

  it("retries the About-tab country read once after a failed browse", async () => {
    let browseCalls = 0;
    const fetchImpl: YouTubeFetch = async (url) => {
      const path = new URL(url).pathname;
      if (path === "/api/v1/channels/UCada") {
        return { ok: true, status: 200, json: async () => ({ author: "Ada", authorId: "UCada", subCount: 12000 }) };
      }
      if (path === "/youtubei/v1/browse") {
        browseCalls += 1;
        if (browseCalls === 1) return { ok: false, status: 503, json: async () => ({}) };
        return {
          ok: true,
          status: 200,
          json: async () => ({ aboutChannelViewModel: { country: "Morocco" } }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const [channel] = await createInvidiousClient("https://invidious.example", fetchImpl).listChannels(["UCada"]);
    expect(browseCalls).toBeGreaterThanOrEqual(2);
    expect(channel?.country).toBe("MA");
  });
});

