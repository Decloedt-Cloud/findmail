import type { CatalogClient } from "@/lib/youtube/client";
import { readRecentPublicVideos } from "@/lib/icp/domain-types";
import { readSpokenLanguage, type SpokenLanguageRead } from "@/lib/icp/confirm-spoken";
import { prisma } from "@/lib/db";
import { AVERAGE_VIEWS_METHOD } from "@/lib/youtube/metrics";
import { LANGUAGE_READ_VERSION } from "@/lib/youtube/spoken-language";

const STATS_SAMPLE = 50;

export type StoredMatchCriteria = {
  languageCheckedAt: Date | null;
  languageReadVersion: number;
  /** Null = not read yet. Empty string = read, no stated place. */
  contentCountries: string | null;
  averageViews: number | null;
  lastActiveAt: Date | null;
  recentPublicVideos: unknown;
  publishesLongForm: boolean | null;
  publishesShorts: boolean | null;
};

/** The language still has to be read and stored. Null is a channel never read. */
export function languageReadDue(
  stored: Pick<StoredMatchCriteria, "languageCheckedAt" | "languageReadVersion"> | null,
): boolean {
  if (!stored) return true;
  return stored.languageCheckedAt == null || stored.languageReadVersion < LANGUAGE_READ_VERSION;
}

/** A stored channel still needs one YouTube read before matching can use it. */
export function needsMatchRead(creator: StoredMatchCriteria | null): boolean {
  if (!creator) return true;
  const languageDue = languageReadDue(creator);
  const countriesDue = creator.contentCountries == null;
  const viewsDue = creator.averageViews == null || creator.lastActiveAt == null;
  const videosDue = readRecentPublicVideos(creator.recentPublicVideos).length === 0;
  const formatDue = creator.publishesLongForm == null && creator.publishesShorts == null;
  return languageDue || countriesDue || viewsDue || videosDue || formatDue;
}

/** Fields a spoken-language read can fill. Null when the read found nothing worth storing. */
export function matchCriteriaPatch(spoken: SpokenLanguageRead, languageDue: boolean) {
  const published = spoken.lastActiveAt ? new Date(spoken.lastActiveAt) : null;
  const lastActiveAt = published && !Number.isNaN(published.getTime()) ? published : null;
  const formats = spoken.publishesLongForm != null || spoken.publishesShorts != null
    ? {
        ...(spoken.publishesLongForm != null ? { publishesLongForm: spoken.publishesLongForm } : {}),
        ...(spoken.publishesShorts != null ? { publishesShorts: spoken.publishesShorts } : {}),
      }
    : null;
  const languageSettled = languageDue && spoken.conclusive;
  const countriesSettled = spoken.countries != null;
  const activity = spoken.averageViews != null || Boolean(lastActiveAt) || Boolean(formats) || spoken.recentPublicVideos.length > 0;
  if (!languageSettled && !countriesSettled && !activity) return null;
  return {
    ...(languageSettled
      ? {
          language: spoken.language,
          languageCheckedAt: new Date(),
          languageReadVersion: LANGUAGE_READ_VERSION,
        }
      : {}),
    ...(countriesSettled ? { contentCountries: spoken.countries } : {}),
    ...(spoken.averageViews != null
      ? { averageViews: spoken.averageViews, averageViewsMethod: AVERAGE_VIEWS_METHOD }
      : {}),
    ...(lastActiveAt ? { lastActiveAt, recentVideoPublishedAt: lastActiveAt } : {}),
    ...(formats ?? {}),
    ...(spoken.recentPublicVideos.length ? { recentPublicVideos: spoken.recentPublicVideos } : {}),
  };
}

/**
 * The one channel read behind both admission and matching.
 *
 * `storeHarvestedChannel` runs this *before* it stores anything, so the activity
 * bar that admits the row and the criteria written on it come from the same
 * read. Two separate reads could disagree, and only one of them decides whether
 * the row is ever proposable.
 *
 * A channel whose language is already settled is read without comments: the
 * comment calls are the expensive part, and they only serve the language signal.
 */
export async function readMatchCriteria(
  client: CatalogClient,
  youtubeChannelId: string,
  languageDue: boolean,
  options?: { commentVideos?: number },
): Promise<SpokenLanguageRead> {
  return readSpokenLanguage(
    client,
    youtubeChannelId,
    undefined,
    languageDue
      ? options?.commentVideos != null
        ? { commentVideos: options.commentVideos }
        : undefined
      : { comments: false, uploadSample: STATS_SAMPLE },
  );
}

/**
 * Writes a read the caller already paid for.
 *
 * Exists so a caller that had to read a channel to decide on it does not pay for
 * a second read just to store the answer. Returns whether anything was written.
 */
export async function saveMatchCriteria(
  creatorId: string,
  spoken: SpokenLanguageRead,
  languageDue: boolean,
): Promise<boolean> {
  const data = matchCriteriaPatch(spoken, languageDue);
  if (!data) return false;
  await prisma.creator.update({ where: { id: creatorId }, data });
  return true;
}

/**
 * Reads a channel once when language, views, format, or recent videos are missing.
 * A channel whose language is already current is read without comments.
 *
 * `commentVideos` caps how many videos are asked for the creator's own comments.
 * Every comment read is one request, and comments are only read when titles and
 * descriptions named no language. A bulk path (the ICP harvest, forty channels
 * per run) passes a small number; a person's import keeps the default (3).
 */
export async function fillMissingMatchCriteria(
  client: CatalogClient,
  creatorId: string,
  youtubeChannelId: string,
  stored: StoredMatchCriteria | null,
  options?: { commentVideos?: number },
) {
  if (!needsMatchRead(stored)) return;
  const languageDue = languageReadDue(stored);
  const spoken = await readMatchCriteria(client, youtubeChannelId, languageDue, options);
  await saveMatchCriteria(creatorId, spoken, languageDue);
}
