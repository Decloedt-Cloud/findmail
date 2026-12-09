import { describe, expect, it } from "vitest";
import { isThirdPartyPage } from "@/lib/email/ownership";

/**
 * The rule exists for one measured mistake: `Next Wave` published a single
 * About link, the Casino de Paris ticket page, and the crawl stored the venue's
 * box office as that creator's contact. `isSameSite` could not catch it — the
 * address really is on the host we crawled; the host was the wrong thing.
 *
 * Each case below is a real URL from the 8,797-site audit, and the pairs that
 * must stay silent matter as much as the ones that fire: a producer's own
 * podcast page carries the show's name in the path too.
 */
const cases = {
  /** A venue's page about a performer. */
  "anne roumanoff": {
    channelName: "Anne Roumanoff",
    websiteUrl: "https://bobino.fr/event-pro/anne-roumanoff",
    rootTitle: "Bobino — Music-Hall parisien",
  },
  /** A ticketing page for a music channel. */
  "next wave": {
    channelName: "Next Wave",
    websiteUrl:
      "https://www.casinodeparis.fr/fr/Next-Wave-Live-En-Spectacle-14-Janvier-2027-Billetterie-Paris",
    rootTitle: "Casino de Paris",
  },
};

describe("isThirdPartyPage fires on a page about the creator that they do not own", () => {
  it("a venue's event page for a performer", () => {
    expect(isThirdPartyPage(cases["anne roumanoff"])).toBe(true);
  });

  it("a venue's ticketing page for a music channel", () => {
    expect(isThirdPartyPage(cases["next wave"])).toBe(true);
  });
});

describe("isThirdPartyPage stays silent when the evidence does not support it", () => {
  it("a producer's own page, whose root brand carries the show's words", () => {
    /* `fourandhalf.com` produces The Property Management Show. The path names
       the show, so a shape rule would flag it — but the site's own title does
       too, which is what says the host is the show's. */
    expect(
      isThirdPartyPage({
        channelName: "The Property Management Show",
        websiteUrl: "https://fourandhalf.com/property-management-podcast",
        rootTitle: "Four and Half | Property Management Company",
      }),
    ).toBe(false);
  });

  it("a resort's page carrying its own brand in the path and the title", () => {
    expect(
      isThirdPartyPage({
        channelName: "Margaritaville Beach Resort",
        websiteUrl: "https://www.margaritavilleresorts.com/margaritaville-beach-resort-orlando",
        rootTitle: "Margaritaville Beach Resorts",
      }),
    ).toBe(false);
  });

  it("a root is the site's own front door", () => {
    expect(
      isThirdPartyPage({
        channelName: "Theo Ritzy",
        websiteUrl: "https://www.ecomaccelerator.fr/",
        rootTitle: "Ecom Accelerator — formation e-commerce",
      }),
    ).toBe(false);
  });

  it("a deep page that does not name the creator", () => {
    /* The creator's business is branded differently from the channel. Their own
       site must not be flagged for that. */
    expect(
      isThirdPartyPage({
        channelName: "Theo Ritzy",
        websiteUrl: "https://www.ecomaccelerator.fr/formations",
        rootTitle: "Ecom Accelerator",
      }),
    ).toBe(false);
  });

  it("an unreadable root title is no evidence", () => {
    expect(
      isThirdPartyPage({
        channelName: "Anne Roumanoff",
        websiteUrl: "https://bobino.fr/event-pro/anne-roumanoff",
        rootTitle: null,
      }),
    ).toBe(false);
  });

  it("an unknown channel name is no evidence", () => {
    expect(
      isThirdPartyPage({
        channelName: null,
        websiteUrl: "https://bobino.fr/event-pro/anne-roumanoff",
        rootTitle: "Bobino — Music-Hall parisien",
      }),
    ).toBe(false);
  });

  it("a malformed URL is no evidence", () => {
    expect(
      isThirdPartyPage({ channelName: "Anne Roumanoff", websiteUrl: "not a url", rootTitle: "Bobino" }),
    ).toBe(false);
  });

  it("a stopword-only channel name is no evidence", () => {
    /* "The Official Channel" folds to nothing; there is no name to look for. */
    expect(
      isThirdPartyPage({
        channelName: "The Official Channel",
        websiteUrl: "https://bobino.fr/event-pro/anne-roumanoff",
        rootTitle: "Bobino",
      }),
    ).toBe(false);
  });
});

describe("isThirdPartyPage folds accents and case", () => {
  it("matches a performer's name written without its diacritics in the path", () => {
    expect(
      isThirdPartyPage({
        channelName: "Sixtine Roumégoux",
        websiteUrl: "https://theatre.fr/programme/sixtine-roumegoux",
        rootTitle: "Théâtre Municipal",
      }),
    ).toBe(true);
  });
});
