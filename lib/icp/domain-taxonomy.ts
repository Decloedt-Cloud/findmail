export const DOMAIN_TAXONOMY_VERSION = 1;

/** Canonical, stable paths. Additions are compatible; renames require a version bump. */
export const DOMAIN_PATHS = [
  "fashion/apparel/streetwear",
  "fashion/apparel/luxury",
  "fashion/apparel/modest-fashion",
  "fashion/apparel/general",
  "fashion/accessories/jewelry",
  "fashion/accessories/bags",
  "fashion/footwear/general",
  "fashion/styling/general",
  "beauty/skincare/general",
  "beauty/makeup/general",
  "beauty/haircare/general",
  "health/medicine/general",
  "health/mental-health/general",
  "health/wellness/general",
  "fitness/training/general",
  "fitness/nutrition/general",
  "food/cooking/general",
  "food/restaurants/general",
  "travel/destinations/general",
  "travel/hospitality/general",
  "technology/software/general",
  "technology/artificial-intelligence/general",
  "technology/consumer-electronics/general",
  "technology/cameras/general",
  "business/entrepreneurship/general",
  "business/marketing/general",
  "business/ecommerce/general",
  "finance/personal-finance/general",
  "finance/investing/general",
  "education/learning/general",
  "education/languages/general",
  "gaming/video-games/general",
  "entertainment/general/general",
  "entertainment/film-tv/general",
  "entertainment/music/general",
  "home/interior-design/general",
  "home/diy/general",
  "automotive/cars/general",
  "parenting/family/general",
  "pets/animal-care/general",
  "sports/general/general",
  "arts/photography/general",
  "arts/design/general",
  "science/general/general",
  "environment/sustainability/general",
] as const;

const DOMAIN_PATH_SET = new Set<string>(DOMAIN_PATHS);

export function isDomainPath(value: unknown): value is string {
  return typeof value === "string" && DOMAIN_PATH_SET.has(value);
}

/** A more specific reply still belongs to the listed branch. `fashion/footwear/sneakers` is footwear. */
export function canonicalizeDomainPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase().replace(/\s+/g, "");
  if (!normalized) return null;
  if (DOMAIN_PATH_SET.has(normalized)) return normalized;
  const parts = normalized.split("/").filter(Boolean);
  // `entertainment/general` → `entertainment/general/general`.
  if (parts.length === 2 && parts[1] === "general") {
    const catchAll = `${parts[0]}/general/general`;
    if (isDomainPath(catchAll)) return catchAll;
  }
  if (parts.length >= 2) {
    const leaf = `${parts[0]}/${parts[1]}/general`;
    if (isDomainPath(leaf)) return leaf;
  }
  if (parts.length >= 1) {
    const top = `${parts[0]}/general/general`;
    if (isDomainPath(top)) return top;
  }
  return null;
}

export function domainTaxonomyPrompt() {
  return DOMAIN_PATHS.join("\n");
}

/**
 * Product domain ↔ content domain that speaks to the same buyer.
 * The taxonomy stores the product under one tree and the channel under another;
 * these pairs are still a match. Prefixes are path prefixes (`fashion/footwear`
 * covers `fashion/footwear/general`). The link is symmetric.
 */
const DOMAIN_AFFINITIES: ReadonlyArray<readonly [string, string]> = [
  ["fashion/footwear", "sports"],
  ["fashion/footwear", "fitness"],
  ["technology/cameras", "arts/photography"],
  ["fitness/nutrition", "health/wellness"],
  ["health/wellness", "fitness"],
  ["technology/consumer-electronics", "gaming"],
  ["food/cooking", "travel"],
  ["food/restaurants", "travel"],
];

function pathUnder(path: string, prefix: string) {
  return path === prefix || path.startsWith(`${prefix}/`);
}

export function domainsAreCompatible(advertiserPath: string, channelPath: string) {
  if (!advertiserPath || !channelPath || advertiserPath === channelPath) return false;
  for (const [left, right] of DOMAIN_AFFINITIES) {
    if (
      (pathUnder(advertiserPath, left) && pathUnder(channelPath, right))
      || (pathUnder(advertiserPath, right) && pathUnder(channelPath, left))
    ) {
      return true;
    }
  }
  return false;
}

export type DomainRelationship =
  | "same_domain"
  | "direct_subdomain"
  | "compatible"
  | "adjacent"
  | "unrelated";

/**
 * Same leaf, same branch, a product↔content affinity, or the same top-level
 * domain. Affinity is closer than adjacency: it is an automatic keep when the
 * audience fit is strong.
 */
export function domainRelationship(
  advertiserPath: string,
  channelPath: string,
): DomainRelationship {
  if (advertiserPath === channelPath) return "same_domain";
  const advertiser = advertiserPath.split("/");
  const channel = channelPath.split("/");
  if (advertiser[0] === channel[0] && advertiser[1] === channel[1]) return "direct_subdomain";
  if (domainsAreCompatible(advertiserPath, channelPath)) return "compatible";
  if (advertiser[0] === channel[0]) return "adjacent";
  return "unrelated";
}

/** Paths that count as a strong domain match for the advertiser. */
export function isMatchingDomain(advertiserPath: string, channelPath: string) {
  const relationship = domainRelationship(advertiserPath, channelPath);
  return (
    relationship === "same_domain"
    || relationship === "direct_subdomain"
    || relationship === "compatible"
  );
}
