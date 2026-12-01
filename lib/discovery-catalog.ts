import { DOMAIN_PATHS } from "@/lib/icp/domain-taxonomy";

/**
 * Same set as Wayo Ads matching (`YOUTUBE_TOP_COUNTRY_CODES`): largest YouTube
 * audiences plus Gulf, Europe and North Africa.
 */
export const DISCOVERY_COUNTRY_CODES = [
  "US", "ID", "BR", "MX", "JP", "TR", "EG", "TH", "KR", "AR", "CA", "CO", "AU",
  "AE", "BH", "KW", "OM", "QA", "SA",
  "DZ", "LY", "MA", "TN",
  "AD", "AL", "AT", "BA", "BE", "BG", "BY", "CH", "CY", "CZ", "DE", "DK", "EE", "ES", "FI",
  "FR", "GB", "GE", "GR", "HR", "HU", "IE", "IS", "IT", "LI", "LT", "LU", "LV", "MC", "MD",
  "ME", "MK", "MT", "NL", "NO", "PL", "PT", "RO", "RS", "RU", "SE", "SI", "SK", "SM", "UA",
  "XK",
] as const;

/**
 * Primary YouTube search phrase per taxonomy path. Discover and the nightly pool
 * use these so stored creators land in domains the ICP matcher already understands.
 */
const DOMAIN_SEARCH_QUERIES: Record<(typeof DOMAIN_PATHS)[number], string> = {
  "fashion/apparel/streetwear": "streetwear",
  "fashion/apparel/luxury": "luxury fashion",
  "fashion/apparel/modest-fashion": "modest fashion",
  "fashion/apparel/general": "fashion",
  "fashion/accessories/jewelry": "jewelry",
  "fashion/accessories/bags": "handbags",
  "fashion/footwear/general": "sneakers",
  "fashion/styling/general": "fashion styling",
  "beauty/skincare/general": "skincare",
  "beauty/makeup/general": "makeup",
  "beauty/haircare/general": "haircare",
  "beauty/fragrance/general": "perfume",
  "health/medicine/general": "medicine",
  "health/mental-health/general": "mental health",
  "health/wellness/general": "wellness",
  "fitness/training/general": "fitness",
  "fitness/nutrition/general": "nutrition",
  "food/cooking/general": "cooking",
  "food/restaurants/general": "restaurants",
  "food/drinks/general": "coffee drinks",
  "travel/destinations/general": "travel",
  "travel/hospitality/general": "hotels",
  "technology/software/general": "software",
  "technology/artificial-intelligence/general": "artificial intelligence",
  "technology/consumer-electronics/general": "gadgets",
  "technology/cameras/general": "cameras",
  "technology/cybersecurity/general": "cybersecurity",
  "business/entrepreneurship/general": "entrepreneurship",
  "business/marketing/general": "marketing",
  "business/ecommerce/general": "ecommerce",
  "business/hr/general": "human resources",
  "finance/personal-finance/general": "personal finance",
  "finance/investing/general": "investing",
  "finance/crypto/general": "cryptocurrency",
  "education/learning/general": "education",
  "education/languages/general": "language learning",
  "gaming/video-games/general": "gaming",
  "entertainment/general/general": "entertainment",
  "entertainment/film-tv/general": "movies",
  "entertainment/music/general": "music",
  "entertainment/comedy/general": "comedy",
  "home/interior-design/general": "interior design",
  "home/diy/general": "diy",
  "home/real-estate/general": "real estate",
  "automotive/cars/general": "cars",
  "automotive/motorcycles/general": "motorcycles",
  "parenting/family/general": "parenting",
  "pets/animal-care/general": "pets",
  "sports/general/general": "sports",
  "sports/football/general": "football",
  "sports/basketball/general": "basketball",
  "sports/running/general": "running",
  "sports/tennis/general": "tennis",
  "arts/photography/general": "photography",
  "arts/design/general": "graphic design",
  "science/general/general": "science",
  "environment/sustainability/general": "sustainability",
  "legal/general/general": "law",
  "agriculture/general/general": "farming",
};

function titleCaseToken(token: string) {
  return token
    .split("-")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/** `fashion/footwear/general` → `Fashion · Footwear`. */
export function discoveryDomainLabel(path: string) {
  const parts = path.split("/").filter((part) => part && part !== "general");
  if (parts.length === 0) return path;
  return parts.map(titleCaseToken).join(" · ");
}

export type DiscoveryDomain = {
  /** Canonical taxonomy path — same id the ICP matcher stores on creators. */
  id: (typeof DOMAIN_PATHS)[number];
  label: string;
  query: string;
};

export const DISCOVERY_DOMAINS: readonly DiscoveryDomain[] = DOMAIN_PATHS.map((path) => ({
  id: path,
  label: discoveryDomainLabel(path),
  query: DOMAIN_SEARCH_QUERIES[path],
}));

export type DiscoveryDomainId = DiscoveryDomain["id"];

/** @deprecated Use DISCOVERY_DOMAINS — Wayo Ads niches are gone; this is the taxonomy list. */
export const DISCOVERY_NICHES = DISCOVERY_DOMAINS;
/** @deprecated Use DiscoveryDomainId */
export type DiscoveryNicheId = DiscoveryDomainId;

const countryNames = new Intl.DisplayNames(["en"], { type: "region" });

export const DISCOVERY_COUNTRIES = DISCOVERY_COUNTRY_CODES.map((code) => ({
  code,
  name: countryNames.of(code) ?? code,
})).sort((a, b) => a.name.localeCompare(b.name, "en"));
