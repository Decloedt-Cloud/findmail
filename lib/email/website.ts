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

/**
 * Host of a URL **or** of a bare domain.
 *
 * `hostOf` calls `new URL`, which throws without a scheme, so
 * `isFreeMailHost("gmail.com")` was silently always false — a repair pass looked
 * for wrong addresses, found none, and reported a clean catalogue. Anything
 * comparing a domain taken out of an email needs this form.
 */
function hostOfLoose(value: string) {
  const trimmed = (value ?? "").trim();
  const direct = hostOf(trimmed);
  if (direct) return direct;
  return /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,24}$/i.test(trimmed) ? trimmed.replace(/^www\./, "").toLowerCase() : "";
}

/**
 * Hosts that sell, stream or host a page *about* the creator: a marketplace
 * shop, a streaming artist page, a payment or gig page.
 *
 * These are a real presence and a creator often publishes nothing else, so the
 * URL is kept. It is not the creator's site: the page belongs to the platform,
 * never publishes the creator's address, and handing the host to a licensed
 * provider queries the platform, not the creator. Measured on 8,797 stored
 * sites: 1,389 (15.8%) were a page like this, the largest wrongly-chosen class.
 */
export const PLATFORM_HOSTS = [
  /* Marketplaces and storefronts. */
  "etsy.com", "amazon.com", "amazon.fr", "amazon.de", "amazon.co.uk", "amazon.it", "amazon.es",
  "ebay.com", "ebay.fr", "gumroad.com", "redbubble.com", "spring.com", "teespring.com",
  "depop.com", "vinted.com", "leboncoin.fr", "fnac.com", "cdiscount.com", "discogs.com",
  /* Streaming, music and podcast catalogues. */
  "spotify.com", "music.apple.com", "apps.apple.com", "podcasts.apple.com",
  "soundcloud.com", "deezer.com", "bandcamp.com", "audible.com", "audible.fr", "iheart.com",
  /* Courses, gigs, payment and funding. `skool.com` is a community/course SaaS:
     the creator's space lives there, the inbox on that host is the platform's. */
  "udemy.com", "skillshare.com", "teachable.com", "skool.com", "fiverr.com", "upwork.com",
  "paypal.me", "paypal.com", "lydia-app.com", "leetchi.com", "gofundme.com",
  /* Documents and forms the creator wrote but published on somebody else's host:
     a Google Doc of commission rules, an order form, a shared folder. The text
     may well contain their address, but the host belongs to Google, so it is
     never the creator's site and never a domain to offer a licensed provider.
     Measured: two short links in one reconciliation run landed here. */
  "docs.google.com", "drive.google.com", "forms.gle", "dropbox.com",
  /* An app listing is the store's page, not the developer's site. */
  "play.google.com",
  /* Catalogues that hold a page *about* the creator rather than belonging to
     them: a film profile, a book profile. */
  "imdb.com", "goodreads.com",
  /* Streaming and community platforms a creator inhabits: a Kick or Rumble
     channel, a Steam group, a VK page, a Tumblr or DeviantArt blog, a Roblox
     game page, a DistroKid artist account. Same rule as above — the page is a
     real presence, the inbox on the host is the platform's. */
  "kick.com", "rumble.com", "vk.com", "tumblr.com", "deviantart.com",
  "steamcommunity.com", "store.steampowered.com", "roblox.com", "itunes.apple.com",
  "distrokid.com", "shazam.com", "webtoons.com", "zen.yandex.ru", "whop.com",
  /* Amazon's and Pinterest's own short domains: a redirect into the shop or
     board above, not a site of their own. */
  "amzn.to", "pin.it",
  /* Payments. */
  "cash.app",
  /* Link-in-bio and messaging channels not already in the hub list.
     `threads.com` is the same service as the `threads.net` in the social list,
     reached through its other domain. The social parser reads only Instagram, X
     and TikTok, so a Threads profile has nowhere to go as a social: classifying
     it as a site would crawl it and mark `@threads.com` `isOnOfficialDomain`,
     while classifying it as a social would drop the URL and could cost the row.
     A presence is the accurate middle. */
  "link.me", "whatsapp.com", "threads.com",
];

/**
 * Raccourcisseurs : un pointeur, pas un site.
 *
 * `safeFetch` suit déjà la redirection et rapporte l'URL finale, mais l'URL
 * stockée reste celle que la chaîne a publiée. Deux conséquences, mesurées sur
 * 8 834 lignes (`bit.ly` est le premier hôte du tas « site propre » avec 91) :
 * l'email trouvé était comparé au domaine du raccourcisseur — donc jamais sur
 * le domaine, donc `LOW` — et le fournisseur licencié était interrogé sur
 * `bit.ly`.
 *
 * Le raccourcisseur n'est ni un site ni un tiers : il est conservé comme URL
 * publiée, crawlé comme avant, et c'est le site d'arrivée qui sert de référence.
 */
export const SHORTENER_HOSTS = [
  "bit.ly", "t.co", "tinyurl.com", "ow.ly", "buff.ly", "goo.gl", "is.gd", "v.gd",
  "cutt.ly", "rb.gy", "shorturl.at", "rebrand.ly", "surl.li", "short.io", "tiny.cc",
  "lnkd.in", "fb.me", "dub.sh", "s.id", "linklyhq.com",
];

export function isShortenerHost(value: string): boolean {
  const host = hostOfLoose(value);
  return host !== "" && matchesHost(host, SHORTENER_HOSTS);
}


/**
 * The host of a mail provider. Never a website: it is where an address lives.
 *
 * Measured as a real failure. `extractUrls` reads `m4ucover@gmail.com` as the
 * bare domain `gmail.com`, which won the official-website choice as soon as
 * shorteners stopped competing for it — and then that same address looked
 * "on the official domain", so a free-mail contact was stored `HIGH`. 13 of 23
 * contacts reconciled by a backfill were upgraded this way before it was caught.
 */
export const FREE_MAIL_HOSTS = [
  "gmail.com", "googlemail.com", "hotmail.com", "hotmail.fr", "outlook.com",
  "outlook.fr", "live.com", "live.fr", "msn.com", "yahoo.com", "yahoo.fr",
  "ymail.com", "aol.com", "aol.fr", "icloud.com", "me.com", "mac.com",
  "protonmail.com", "proton.me", "pm.me", "gmx.com", "gmx.fr", "gmx.de",
  "web.de", "free.fr", "orange.fr", "wanadoo.fr", "laposte.net", "sfr.fr",
  "bbox.fr", "numericable.fr", "aliceadsl.fr", "club-internet.fr", "voila.fr",
  "yopmail.com", "mail.com", "zoho.com", "tutanota.com", "tuta.io",
];

export function isFreeMailHost(value: string): boolean {
  const host = hostOfLoose(value);
  return host !== "" && matchesHost(host, FREE_MAIL_HOSTS);
}

/**
 * The host belongs to a marketplace, a streaming service, a payment page or a
 * document host — never to the creator.
 *
 * Asked about an **address** here, not a site: `service@paypal.com` is read on
 * PayPal's own page, so it is the platform's inbox. A crawl that only checks
 * whether the mailbox exists cannot see that, and the channel then looked
 * reachable to an advertiser it could never be written to.
 */
export function isPlatformHost(value: string): boolean {
  const host = hostOfLoose(value);
  return host !== "" && matchesHost(host, PLATFORM_HOSTS);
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
     channel as unreachable — ten out of ten in a measured slice.
     An email address looks identical to a bare domain, so the match is kept only
     when it is not part of one: `m4ucover@gmail.com` used to yield
     `https://gmail.com`, which then won the official-website choice and made the
     address itself look "on the official domain". */
  const bare = [...text.matchAll(/\b[a-z0-9][a-z0-9.-]*\.([a-z]{2,24})\b(?:\/[^\s<>"'`)\]]*)?/gi)]
    .filter((match) => BARE_TLDS.has((match[1] ?? "").toLowerCase()))
    .filter((match) => (text[(match.index ?? 0) - 1] ?? "") !== "@")
    .map((match) => match[0]);
  return [
    ...matches,
    ...www.map((value) => `https://${value}`),
    ...bare.map((value) => `https://${value}`),
  ]
    .map((value) => value.replace(/[.,;:!?]+$/, ""))
    .filter((value, index, all) => all.indexOf(value) === index);
}

export function classifyUrl(value: string): "social" | "hub" | "platform" | "shortener" | "email" | "website" | "invalid" {
  const host = hostOf(value);
  if (!host) return "invalid";
  if (matchesHost(host, SOCIAL_HOSTS)) return "social";
  if (matchesHost(host, HUB_HOSTS)) return "hub";
  if (matchesHost(host, PLATFORM_HOSTS)) return "platform";
  if (matchesHost(host, SHORTENER_HOSTS)) return "shortener";
  /* A mail provider is where an address lives, not a site to crawl. */
  if (matchesHost(host, FREE_MAIL_HOSTS)) return "email";
  return "website";
}

export function chooseOfficialWebsite(links: string[]) {
  const websites: string[] = [];
  const hubs: string[] = [];
  const platforms: string[] = [];
  const shorteners: string[] = [];
  for (const link of links) {
    const kind = classifyUrl(link);
    if (kind === "website") websites.push(link);
    if (kind === "hub") hubs.push(link);
    if (kind === "platform") platforms.push(link);
    if (kind === "shortener") shorteners.push(link);
  }
  /* A platform page is the creator's presence, not their site. The URL is kept
     so the row keeps a reachable path, but `crawlable` is false: the page cannot
     carry the creator's address and its host would only be the platform's.
     A shortener is the opposite: it is kept and crawled, because following it is
     the only way to learn where it points. */
  const website = websites[0] ?? shorteners[0] ?? platforms[0] ?? null;
  const crawlable = websites.length > 0 || shorteners.length > 0;
  const evidence = website
    ? websites.length > 0
      ? websites.length === 1
        ? "Linked from the channel description or public channel links."
        : `First of ${websites.length} public links. Other links were not treated as the official website: ${websites.slice(1, 4).join(", ")}`
      : shorteners.length > 0
        ? "Only a shortened link was published. The site is the one it redirects to."
        : "Only a platform page (storefront, streaming or payment) was published. Kept as a presence; not crawled as the creator's website."
    : hubs.length > 0
      ? "Only a link hub was published. It was not stored as the official website."
      : "No official website was found in public channel metadata.";
  return { website, crawlable, hubs, platforms, shorteners, otherWebsites: websites.slice(1), evidence };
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
