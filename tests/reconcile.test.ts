import { describe, expect, it } from "vitest";
import { claimsFreeMailAsOwnDomain, verdictFromResolvedSite } from "@/lib/email/reconcile";

/**
 * The first version of the backfill decided from the addresses a fresh crawl
 * re-found, and wrote any verdict the crawl produced. Two real runs then:
 *   - demoted six legitimate contacts (`hello@moonbug.com` …) because a short
 *     link did not resolve and the address was compared to `bit.ly`;
 *   - reported "already matches where the link lands" for 23 rows while the
 *     six stayed demoted, because the crawl had not reproduced them.
 * These cases pin the two rules that prevent both.
 */
describe("a promotion needs a resolved site that is the channel's own", () => {
  it("promotes an address on the site the link resolved to", () => {
    expect(
      verdictFromResolvedSite({
        normalizedEmail: "hello@moonbug.com",
        resolvedWebsiteUrl: "https://www.moonbug.com/about",
        thirdPartyPage: false,
      }),
    ).toEqual({ confidenceStatus: "HIGH", isOnOfficialDomain: true });
  });

  it("promotes without the crawl having to re-find the address", () => {
    /* The decision only reads the stored address and the site. Whether the page
       still lists it is irrelevant — that is what broke the six. */
    expect(
      verdictFromResolvedSite({
        normalizedEmail: "mail@camp4happiness.de",
        resolvedWebsiteUrl: "https://camp4happiness.de/",
        thirdPartyPage: false,
      }),
    ).not.toBeNull();
  });

  it("gives nothing when the site was never reached", () => {
    /* A robots wall or a timeout is ignorance, not a verdict. This is the exact
       case that overwrote a correct HIGH with LOW. */
    expect(
      verdictFromResolvedSite({
        normalizedEmail: "hello@moonbug.com",
        resolvedWebsiteUrl: null,
        thirdPartyPage: false,
      }),
    ).toBeNull();
  });

  it("gives nothing when the site is a page about the channel on someone else's host", () => {
    /* `billetterie@bobino.fr` sits on the host we crawled, so a domain test
       alone would promote it. It is the venue's address. */
    expect(
      verdictFromResolvedSite({
        normalizedEmail: "billetterie@bobino.fr",
        resolvedWebsiteUrl: "https://bobino.fr/event-pro/anne-roumanoff",
        thirdPartyPage: true,
      }),
    ).toBeNull();
  });

  it("gives nothing for a mail provider, whatever the site is", () => {
    expect(
      verdictFromResolvedSite({
        normalizedEmail: "m4ucover@gmail.com",
        resolvedWebsiteUrl: "https://gmail.com",
        thirdPartyPage: false,
      }),
    ).toBeNull();
  });

  it("gives nothing when the address is on another domain", () => {
    expect(
      verdictFromResolvedSite({
        normalizedEmail: "contact@autre-societe.fr",
        resolvedWebsiteUrl: "https://ma-marque.fr/",
        thirdPartyPage: false,
      }),
    ).toBeNull();
  });
});

describe("the one demotion that needs no crawl", () => {
  it("flags an address claiming a mail provider as its own domain", () => {
    expect(
      claimsFreeMailAsOwnDomain({ normalizedEmail: "bad.tips@gmail.com", isOnOfficialDomain: true }),
    ).toBe(true);
    expect(
      claimsFreeMailAsOwnDomain({ normalizedEmail: "k.celenza@hotmail.com", isOnOfficialDomain: true }),
    ).toBe(true);
    expect(
      claimsFreeMailAsOwnDomain({ normalizedEmail: "online.waldi@gmx.de", isOnOfficialDomain: true }),
    ).toBe(true);
  });

  it("leaves a real company domain alone", () => {
    expect(
      claimsFreeMailAsOwnDomain({ normalizedEmail: "shop@rwl.fitness", isOnOfficialDomain: true }),
    ).toBe(false);
    expect(
      claimsFreeMailAsOwnDomain({ normalizedEmail: "did@festo.com", isOnOfficialDomain: true }),
    ).toBe(false);
  });

  it("says nothing when the flag is already false", () => {
    expect(
      claimsFreeMailAsOwnDomain({ normalizedEmail: "bad.tips@gmail.com", isOnOfficialDomain: false }),
    ).toBe(false);
  });
});
