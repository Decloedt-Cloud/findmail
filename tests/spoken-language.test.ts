import { describe, expect, it } from "vitest";
import { readContentCountries } from "@/lib/youtube/content-country";
import { MARKET_LANGUAGES } from "@/lib/youtube/market-aliases";
import { channelLanguageRead, channelSpokenLanguage, isSpecificLanguageChoice, languageFromTitle } from "@/lib/youtube/spoken-language";

describe("spoken language", () => {
  it("reads a language from the title", () => {
    expect(languageFromTitle("Ma routine du matin pour une peau saine")).toBe("fr");
    expect(languageFromTitle("How to grow on YouTube with this strategy")).toBe("en");
    expect(languageFromTitle("Cómo preparar una tarta para niños")).toBe("es");
    expect(languageFromTitle("Wie ich mein Zimmer eingerichtet habe")).toBe("de");
    expect(languageFromTitle("مراجعة أفضل كاميرا للمبتدئين")).toBe("ar");
    expect(languageFromTitle("Najlepsze triki na łowienie")).toBe("pl");
    expect(languageFromTitle("iPhone 16 unboxing")).toBeNull();
  });

  it("reads a French title whose only mark is an accent", () => {
    expect(languageFromTitle("Publicité Facebook - réussir malgré iOS14 et iOS15")).toBe("fr");
    expect(languageFromTitle("Publicité, créativité et idées")).toBe("fr");
    /* One accent is a loanword, not a language. */
    expect(languageFromTitle("Formation en marketing numérique")).toBeNull();
    /* The same two accented characters belong to Italian, Spanish and Portuguese. */
    expect(languageFromTitle("Perché è così")).toBe("it");
    expect(languageFromTitle("Después también")).toBe("es");
    expect(languageFromTitle("Você também")).toBe("pt");
  });

  it("reads Swedish, and does not mistake it for German", () => {
    expect(languageFromTitle("Så bygger du ett starkt varumärke")).toBe("sv");
    expect(languageFromTitle("Marknadsföring för små företag")).toBe("sv");
    expect(languageFromTitle("Vad är SEO egentligen")).toBe("sv");
    /* An umlaut is not a language: with no German word to back it, the title
       stays unread rather than being labelled German. */
    expect(languageFromTitle("Digital marknadsföring 2026")).toBeNull();
    expect(languageFromTitle("Zimmer ä ö")).toBeNull();
    expect(languageFromTitle("Wie ich nicht aufgeben kann")).toBe("de");
  });

  it("does not read an English title as Swedish", () => {
    /* `för` folds to `for`. At 2 points it made every "…for beginners" title
       Swedish — 4 555 `sv` votes in a measured catalog, ahead of Spanish and
       German, on channels that were plainly English. */
    expect(languageFromTitle("Yoga for beginners")).not.toBe("sv");
    expect(languageFromTitle("Skincare for sensitive skin")).not.toBe("sv");
    expect(languageFromTitle("Budget meals for students")).not.toBe("sv");
    expect(languageFromTitle("Trail running for weight loss")).not.toBe("sv");
    expect(languageFromTitle("Solo travel for introverts")).not.toBe("sv");
    expect(languageFromTitle("Migraine relief for busy people")).not.toBe("sv");
    /* The same collision, from the other side: a real Swedish line still reads. */
    expect(languageFromTitle("Yoga för nybörjare och alla andra")).toBe("sv");
  });

  it("can produce every language the harvest asks a market for", () => {
    const samples: Record<string, string> = {
      fr: "Comment gérer votre budget",
      nl: "Hoe ik een bedrijf opbouw",
      de: "Wie ich nicht aufgeben kann",
      it: "Perché questo non funziona",
      es: "Cómo preparar una tarta para niños",
      pt: "Como não perder tempo",
      pl: "Jak nie tracić czasu",
      sv: "Så bygger du ett starkt varumärke",
      ar: "مراجعة أفضل كاميرا للمبتدئين",
      en: "How to grow with this strategy",
    };
    for (const languages of Object.values(MARKET_LANGUAGES)) {
      for (const code of languages) {
        /* A code a market relies on but the reader cannot return is a dead
           fallback — `sv` sat in this table unreadable. */
        expect(samples[code], `no sample title for market language "${code}"`).toBeDefined();
        expect(languageFromTitle(samples[code]), `"${code}" is unreadable`).toBe(code);
      }
    }
  });

  it("keeps a channel whose recent titles agree", () => {
    expect(channelSpokenLanguage([
      { title: "Comment filmer avec cette lumière", defaultAudioLanguage: "en" },
      { title: "Une journée dans notre studio", defaultLanguage: "en" },
    ])).toBe("fr");
    expect(channelSpokenLanguage([
      { title: "Morning routine for your skin", defaultAudioLanguage: "fr" },
      { title: "What I bought this week", defaultLanguage: "fr" },
    ])).toBe("en");
    expect(channelSpokenLanguage([
      { title: "Comment filmer avec cette lumière" },
      { title: "iPhone 16 unboxing" },
    ])).toBe("fr");
    expect(channelSpokenLanguage([
      { title: "Comment filmer avec cette lumière" },
      { title: "Une journée dans notre studio" },
      { title: "How to grow on YouTube with this strategy" },
      { title: "What I bought this week" },
    ])).toBe("en,fr");
  });

  it("keeps a language from the description or the comments beside the titles", () => {
    expect(channelSpokenLanguage([
      { title: "iPhone 16", description: "Aujourd'hui je vous montre comment filmer avec cette lumière" },
      { title: "Episode 4", description: "Une journée dans notre studio pour tester ce micro" },
    ])).toBe("fr");
    expect(channelSpokenLanguage([
      { title: "How to grow on YouTube with this strategy", description: "Aujourd'hui je vous montre comment filmer avec cette lumière" },
      { title: "What I bought this week", description: "Une journée dans notre studio pour tester ce micro" },
    ])).toBe("en,fr");
    expect(channelSpokenLanguage([
      {
        title: "Episode 4",
        description: "GTX 4090",
        creatorComments: ["Merci pour cette vidéo"],
      },
    ])).toBe("fr");
    expect(channelSpokenLanguage([
      { title: "Comment filmer avec cette lumière", comments: ["This is the best video", "Love your channel"] },
      { title: "Une journée dans notre studio", comments: ["What a great video from the start"] },
    ])).toBe("fr");
    expect(channelSpokenLanguage([
      { title: "How to grow on YouTube with this strategy", creatorComments: ["Merci pour cette vidéo"] },
      { title: "What I bought this week" },
    ])).toBe("en,fr");
    expect(channelSpokenLanguage([
      { title: "Comment filmer avec cette lumière" },
      { title: "Une journée dans notre studio" },
      { title: "What I bought this week" },
    ])).toBe("en,fr");
    expect(channelSpokenLanguage([
      { title: "Comment filmer avec cette lumière" },
      { title: "What I bought this week" },
    ])).toBe("en,fr");
    expect(channelLanguageRead([
      { title: "Comment filmer avec cette lumière" },
      { title: "What I bought this week" },
    ]).conclusive).toBe(true);
    expect(channelLanguageRead([
      { title: "Episode 4" },
      { title: "iPhone 16" },
      { title: "GTX 4090" },
      { title: "Unboxing" },
    ]).conclusive).toBe(false);
    expect(channelLanguageRead(
      Array.from({ length: 12 }, () => ({ title: "Episode" })),
    ).conclusive).toBe(true);
  });

  it("settles a short channel once every upload it has was read", () => {
    const short = [
      { title: "Episode 4" },
      { title: "iPhone 16" },
      { title: "GTX 4090" },
    ];
    expect(channelLanguageRead(short).conclusive).toBe(false);
    expect(channelLanguageRead(short, { exhausted: true }).conclusive).toBe(true);
    expect(channelLanguageRead(short, { exhausted: true }).language).toBeNull();
  });

  it("reads a country the channel states, and ignores one passing mention", () => {
    expect(readContentCountries([
      { title: "", description: "Basée à Lyon. Vidéos chaque semaine.", about: true },
    ]).countries).toEqual(["FR"]);
    expect(readContentCountries([
      { title: "Vlog en France" },
    ]).countries).toEqual([]);
    expect(readContentCountries([
      { title: "Vlog en France" },
      { title: "Retour en France" },
    ]).countries).toEqual(["FR"]);
    expect(readContentCountries([
      { title: "Weekend in Paris" },
      { title: "Episode 4" },
    ]).countries).toEqual([]);
    expect(readContentCountries([
      { title: "Weekend in Liege" },
      { title: "Retour a Liege" },
    ]).countries).toEqual(["BE"]);
    expect(readContentCountries([
      { title: "Weekend in Paris" },
      { title: "Lunch in Lyon" },
    ]).countries).toEqual(["FR"]);
  });

  it("does not treat every language as a specific choice", () => {
    expect(isSpecificLanguageChoice([])).toBe(false);
    expect(isSpecificLanguageChoice(["fr"])).toBe(true);
    expect(isSpecificLanguageChoice(["fr", "en", "de", "es", "ar", "pt", "it"])).toBe(true);
  });
});
