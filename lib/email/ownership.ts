/**
 * Whether a chosen "official website" is really a page about the creator on
 * someone else's host.
 *
 * Why this exists: the About panel's Links are the only place many channels
 * publish a site, and reading them closed a dead end. But a link is not proof of
 * ownership. `Next Wave` (a music/events channel) published one link, the Casino
 * de Paris ticket page, and the crawl returned `billetterie@casinodeparis.fr` —
 * the venue's box office stored as that creator's contact.
 *
 * Why not just `isSameSite`: for that case the address really is on the host we
 * crawled, so the domain test passes. The host itself is the thing that is wrong.
 *
 * Why not a plain URL-shape rule: a shape cannot tell `bobino.fr/event-pro/
 * anne-roumanoff` (a venue's page about a performer, theirs is not) from
 * `fourandhalf.com/property-management-podcast` (the company that produces the
 * show). Both are deep pages carrying the creator's name.
 *
 * The signal that does separate them is the host's own brand. A page *about* the
 * creator sits on a host whose root title names somebody else. So this fires only
 * when all three hold — and stays silent whenever the evidence is missing,
 * because a downgraded good contact costs more than an un-flagged bad one:
 *
 *   1. the chosen URL is an inner page, not a root;
 *   2. that path names the creator (the page is about them);
 *   3. the host's root title names the creator nowhere (they do not own it).
 *
 * Checked against the measured examples: `bobino.fr` and `casinodeparis.fr` fire;
 * `fourandhalf.com` (title mentions property management) and
 * `margaritavilleresorts.com` (title carries the brand) do not, and a root like
 * `ecomaccelerator.fr` never qualifies.
 */

/** Words that carry no identity, dropped before comparing names. */
const STOPWORDS = new Set([
  /* English */
  "the", "and", "for", "with", "your", "you", "our", "from", "about", "this", "that",
  "into", "official", "channel", "channels", "site", "page", "video", "videos",
  "live", "news", "blog", "show", "home", "best", "all", "new", "more", "plus", "media",
  "groupe", "group", "company", "shop", "store", "online", "world", "club", "team",
  /* French */
  "les", "des", "une", "pour", "avec", "sur", "dans", "par", "est", "aux", "nos", "vos",
  "son", "ses", "que", "qui", "tout", "tous", "toute", "chez", "bien",
]);

/** The channel's identity words, folded: accents stripped, case, stopwords gone. */
function foldedTokens(value: string | null | undefined): string[] {
  return (value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 4 && !STOPWORDS.has(token));
}

function overlaps(left: string[], right: string[]): boolean {
  if (left.length === 0 || right.length === 0) return false;
  const set = new Set(right);
  return left.some((token) => set.has(token));
}

/**
 * The cheap half: is the chosen URL an inner page that names the creator?
 *
 * `true` means the page is *about* them — which is true both for their own
 * `/podcast` page and for a venue's `/event/them`. It does not settle ownership;
 * it only says the question is worth one extra request to the site root.
 */
export function pathNamesCreator(input: {
  channelName: string | null | undefined;
  websiteUrl: string;
}): boolean {
  let url: URL;
  try {
    url = new URL(input.websiteUrl);
  } catch {
    return false;
  }
  /* A root is the site's own front door — no judgement to make. */
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length === 0) return false;

  const channel = foldedTokens(input.channelName);
  if (channel.length === 0) return false;

  let path: string;
  try {
    path = decodeURIComponent(segments.join(" "));
  } catch {
    path = segments.join(" ");
  }
  return overlaps(channel, foldedTokens(path));
}

/**
 * The full judgement. `true` only when the page is demonstrably about the
 * creator on a host that is demonstrably not theirs. Every missing piece of
 * evidence returns `false`, because a downgraded good contact costs more than an
 * un-flagged bad one.
 */
export function isThirdPartyPage(input: {
  channelName: string | null | undefined;
  websiteUrl: string;
  /** The site root's `<title>`. `null` when it could not be read. */
  rootTitle: string | null | undefined;
}): boolean {
  if (!pathNamesCreator(input)) return false;

  /* No readable root title is no evidence. Stay silent. */
  const brand = foldedTokens(input.rootTitle);
  if (brand.length === 0) return false;

  /* The host's own brand carries the creator: it is theirs. */
  return !overlaps(foldedTokens(input.channelName), brand);
}
