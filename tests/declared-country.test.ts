import { describe, expect, it } from "vitest";
import type { YouTubeFetch } from "@/lib/youtube/client";
import {
  countryCodeFromName,
  declaredCountryFromBrowse,
  extractYtInitialData,
  readDeclaredCountry,
} from "@/lib/youtube/declared-country";
import { createInvidiousClient } from "@/lib/youtube/invidious";

function aboutHtml(country: string) {
  const data = {
    onResponseReceivedEndpoints: [
      {
        showEngagementPanelEndpoint: {
          engagementPanel: {
            engagementPanelSectionListRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [
                    {
                      itemSectionRenderer: {
                        contents: [
                          {
                            aboutChannelRenderer: {
                              metadata: {
                                aboutChannelViewModel: { country },
                              },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      },
    ],
  };
  return `<!doctype html><html><script>var ytInitialData = ${JSON.stringify(data)};</script></html>`;
}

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
    expect(declaredCountryFromBrowse({
      onResponseReceivedEndpoints: [
        {
          showEngagementPanelEndpoint: {
            engagementPanel: {
              aboutChannelRenderer: {
                metadata: { aboutChannelViewModel: { country: "Morocco" } },
              },
            },
          },
        },
      ],
    })).toBe("MA");
    expect(declaredCountryFromBrowse({ country: "France" })).toBeNull();
  });

  it("extracts ytInitialData with nested braces inside strings", () => {
    const html = `<script>var ytInitialData = ${JSON.stringify({
      aboutChannelViewModel: { country: "France", note: "has { braces }" },
    })};</script>`;
    expect(declaredCountryFromBrowse(extractYtInitialData(html))).toBe("FR");
  });

  it("stores the About country on an Invidious channel and leaves it empty when the read fails", async () => {
    const fetchImpl: YouTubeFetch = async (url) => {
      const path = new URL(url).pathname;
      if (path === "/api/v1/channels/UCada") {
        return { ok: true, status: 200, json: async () => ({ author: "Ada", authorId: "UCada", subCount: 12000 }), text: async () => "" };
      }
      if (path.includes("/channel/UCada")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({}),
          text: async () => aboutHtml("France"),
        };
      }
      return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
    };
    const client = createInvidiousClient("https://invidious.example", fetchImpl);
    const [channel] = await client.listChannels(["UCada"]);
    expect(channel?.country).toBe("FR");

    const offline: YouTubeFetch = async (url) => {
      const path = new URL(url).pathname;
      if (path.startsWith("/api/v1/channels/")) {
        return { ok: true, status: 200, json: async () => ({ author: "Ada", authorId: "UCada", subCount: 12000 }), text: async () => "" };
      }
      return { ok: false, status: 429, json: async () => ({}), text: async () => "" };
    };
    const [missing] = await createInvidiousClient("https://invidious.example", offline).listChannels(["UCada"]);
    expect(missing?.country).toBeNull();
  });

  it("retries the About page once after a failed fetch", async () => {
    let aboutCalls = 0;
    const fetchImpl: YouTubeFetch = async (url) => {
      const path = new URL(url).pathname;
      if (path.includes("/channel/UCada") && !path.includes("/api/")) {
        aboutCalls += 1;
        if (aboutCalls === 1) return { ok: false, status: 503, json: async () => ({}), text: async () => "" };
        return {
          ok: true,
          status: 200,
          json: async () => ({}),
          text: async () => aboutHtml("Morocco"),
        };
      }
      return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
    };
    const country = await readDeclaredCountry("UCada", fetchImpl);
    expect(aboutCalls).toBe(2);
    expect(country).toBe("MA");
  });
});
