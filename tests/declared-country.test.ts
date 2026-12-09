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

  /* Measured on the production server: the About page answered
     `"country":"États-Unis"` — the label follows the requesting IP, not just
     `accept-language`. An English-only table read that as no country at all, so
     every channel was dropped as "wrong country". */
  it("reads the label YouTube prints in a language other than English", () => {
    expect(countryCodeFromName("États-Unis")).toBe("US");
    expect(countryCodeFromName("Etats-Unis")).toBe("US");
    expect(countryCodeFromName("Allemagne")).toBe("DE");
    expect(countryCodeFromName("Royaume-Uni")).toBe("GB");
    expect(countryCodeFromName("España")).toBe("ES");
    expect(countryCodeFromName("Deutschland")).toBe("DE");
    expect(countryCodeFromName("Italia")).toBe("IT");
    expect(countryCodeFromName("Brasil")).toBe("BR");
    expect(countryCodeFromName("Sverige")).toBe("SE");
  });

  it("keeps the English answer when two languages spell a name differently", () => {
    /* English is built first, so a shared spelling keeps the English code. */
    expect(countryCodeFromName("France")).toBe("FR");
    expect(countryCodeFromName("Canada")).toBe("CA");
    expect(countryCodeFromName("Mexico")).toBe("MX");
  });

  it("never picks a retired code that ICU still aliases to a live country", () => {
    // DD, BU, CS, VD, RH, NH, YD, AN all resolve to a live country's label in
    // ICU. Taking the alphabetically first code picked the retired one.
    expect(countryCodeFromName("Germany")).toBe("DE");
    expect(countryCodeFromName("Vietnam")).toBe("VN");
    expect(countryCodeFromName("Serbia")).toBe("RS");
    expect(countryCodeFromName("Myanmar (Burma)")).toBe("MM");
    expect(countryCodeFromName("Zimbabwe")).toBe("ZW");
    expect(countryCodeFromName("Vanuatu")).toBe("VU");
    expect(countryCodeFromName("Yemen")).toBe("YE");
    expect(countryCodeFromName("Curaçao")).toBe("CW");
    // A retired code typed as a bare label is not a country.
    expect(countryCodeFromName("DD")).toBeNull();
  });

  it("reads YouTube spellings that differ from the ICU label", () => {
    expect(countryCodeFromName("Myanmar")).toBe("MM");
    expect(countryCodeFromName("Hong Kong")).toBe("HK");
    expect(countryCodeFromName("Congo - Brazzaville")).toBe("CG");
    expect(countryCodeFromName("Congo - Kinshasa")).toBe("CD");
    expect(countryCodeFromName("Timor-Leste")).toBe("TL");
    expect(countryCodeFromName("Türkiye")).toBe("TR");
    expect(countryCodeFromName("Czech Republic")).toBe("CZ");
    expect(countryCodeFromName("Côte d'Ivoire")).toBe("CI");
    expect(countryCodeFromName("Bosnia & Herzegovina")).toBe("BA");
    expect(countryCodeFromName("Guinea-Bissau")).toBe("GW");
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
