const SOCIAL_HOSTS = [
  "youtube.com",
  "youtu.be",
  "facebook.com",
  "fb.com",
  "instagram.com",
  "twitter.com",
  "x.com",
  "tiktok.com",
  "discord.gg",
  "discord.com",
  "twitch.tv",
  "linkedin.com",
  "reddit.com",
  "patreon.com",
  "github.com",
  "t.me",
  "telegram.me",
  "wa.me",
  "pinterest.com",
  "snapchat.com",
  "threads.net",
  "bsky.app",
  "ko-fi.com",
  "buymeacoffee.com",
];

const HUB_HOSTS = [
  "linktr.ee",
  "linktree.com",
  "beacons.ai",
  "bio.link",
  "solo.to",
  "campsite.bio",
  "stan.store",
  "hoo.be",
  "taplink.cc",
  "lnk.bio",
  "allmylinks.com",
  "carrd.co",
];

function hostOf(value: string) {
  try {
    return new URL(value).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}

function matchesHost(host: string, suffixes: string[]) {
  return suffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

/**
 * TLDs that may end a bare domain ("StrategeMarketing.com", not
 * "https://stratege marketing.com"). A closed list because the bare form is
 * otherwise ambiguous: `photo.png`, `video.mp4`, `e.g.` and `etc.` all look like
 * `word.tld`, and `assessEmail`-style crawling of a file name would waste the
 * page budget on a 404.
 */
const BARE_TLDS = new Set([
  "com", "net", "org", "edu", "gov", "int", "biz", "info", "name", "pro",
  "io", "co", "app", "dev", "ai", "so", "sh", "gg", "tv", "ly", "fm", "me",
  "xyz", "site", "online", "store", "shop", "tech", "agency", "studio",
  "design", "digital", "marketing", "consulting", "group", "media", "blog",
  /* Markets the harvest rotates on, so a local domain is not ignored. */
  "fr", "be", "de", "it", "es", "nl", "pt", "pl", "se", "ma", "ae", "ca",
  "uk", "us", "ch", "at", "dk", "no", "fi", "ie", "gr", "ro", "cz", "hu",
  "lu", "mc", "tn", "dz", "sa", "qa", "kw", "bh", "om", "eg",
  /* Every host the crawler already knows contributes its own last label, so a
     bare "linktr.ee/me" or "bio.link/me" is read like its https form. Kept in
     one place with the host lists instead of a second hand-maintained list. */
  ...[...SOCIAL_HOSTS, ...HUB_HOSTS]
    .map((host) => host.split(".").pop() ?? "")
    .filter((label) => label.length >= 2),
]);

export function extractUrls(text: string) {
  const matches = text.match(/https?:\/\/[^\s<>"'`)\]]+/gi) ?? [];
  const www = text.match(/\bwww\.[a-z0-9.-]+\.[a-z]{2,}(?:\/[^\s<>"'`)\]]*)?/gi) ?? [];
  /* A creator writes "mychannel.com" far more often than "https://mychannel.com".
     Without this the harvest read no website, crawled nothing, and dropped the
     channel as unreachable — ten out of ten in a measured slice. */
  const bare = [...text.matchAll(/\b[a-z0-9][a-z0-9.-]*\.([a-z]{2,24})\b(?:\/[^\s<>"'`)\]]*)?/gi)]
    .filter((match) => BARE_TLDS.has((match[1] ?? "").toLowerCase()))
    .map((match) => match[0]);
  return [
    ...matches,
    ...www.map((value) => `https://${value}`),
    ...bare.map((value) => `https://${value}`),
  ]
    .map((value) => value.replace(/[.,;:!?]+$/, ""))
    .filter((value, index, all) => all.indexOf(value) === index);
}

export function classifyUrl(value: string): "social" | "hub" | "website" | "invalid" {
  const host = hostOf(value);
  if (!host) return "invalid";
  if (matchesHost(host, SOCIAL_HOSTS)) return "social";
  if (matchesHost(host, HUB_HOSTS)) return "hub";
  return "website";
}

export function chooseOfficialWebsite(links: string[]) {
  const websites: string[] = [];
  const hubs: string[] = [];
  for (const link of links) {
    const kind = classifyUrl(link);
    if (kind === "website") websites.push(link);
    if (kind === "hub") hubs.push(link);
  }
  const website = websites[0] ?? null;
  const evidence = website
    ? websites.length === 1
      ? "Linked from the channel description or public channel links."
      : `First of ${websites.length} public links. Other links were not treated as the official website: ${websites.slice(1, 4).join(", ")}`
    : hubs.length > 0
      ? "Only a link hub was published. It was not stored as the official website."
      : "No official website was found in public channel metadata.";
  return { website, hubs, otherWebsites: websites.slice(1), evidence };
}

export const CONTACT_PATHS = ["/contact", "/contact-us", "/about", "/business", "/partnerships", "/work-with-me"];

const CONTACT_LINK = /contact|about|partner|business|collab|sponsor|work-with|advertise/i;

export function contactLinksFromHtml(html: string, pageUrl: string) {
  const base = new URL(pageUrl);
  const hrefs = [...html.matchAll(/href\s*=\s*["']([^"']+)["']/gi)].map((match) => match[1] ?? "");
  const links: string[] = [];
  for (const href of hrefs) {
    if (!href || href.startsWith("#") || href.startsWith("mailto:") || href.startsWith("tel:")) continue;
    if (!CONTACT_LINK.test(href)) continue;
    try {
      const url = new URL(href, base);
      if (url.hostname !== base.hostname) continue;
      url.hash = "";
      links.push(url.toString());
    } catch {
      continue;
    }
  }
  return [...new Set(links)];
}

export function candidateContactUrls(websiteUrl: string, homepageHtml?: string) {
  const origin = new URL(websiteUrl);
  const seeded = CONTACT_PATHS.map((path) => new URL(path, origin).toString());
  const discovered = homepageHtml ? contactLinksFromHtml(homepageHtml, websiteUrl) : [];
  return [...new Set([websiteUrl, ...seeded, ...discovered])];
}

export function domainFromWebsite(websiteUrl: string) {
  return new URL(websiteUrl).hostname.replace(/^www\./, "").toLowerCase();
}
