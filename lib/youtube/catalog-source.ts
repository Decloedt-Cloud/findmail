import { prisma } from "@/lib/db";
import { invidiousInstance } from "@/lib/youtube/invidious";

export const CATALOG_SOURCE_KEY = "catalogSource";

export type CatalogSource = "youtube" | "invidious";

export function resolveCatalogSource(
  saved: string | null | undefined,
  available: { youtube: boolean; invidious: boolean },
): CatalogSource {
  if (saved === "invidious" && available.invidious) return "invidious";
  return "youtube";
}

export function catalogAvailability() {
  return {
    youtube: Boolean(process.env.YOUTUBE_API_KEY?.trim()),
    invidious: Boolean(invidiousInstance(process.env.INVIDIOUS_INSTANCE)),
  };
}

/** The source Settings chose. YouTube stays the default until an admin switches. */
export async function readCatalogSource(): Promise<CatalogSource> {
  const row = await prisma.appSetting.findUnique({ where: { key: CATALOG_SOURCE_KEY } });
  return resolveCatalogSource(row?.value, catalogAvailability());
}
