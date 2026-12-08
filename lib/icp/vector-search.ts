import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { ICP_MAX_SUBSCRIBERS, ICP_MIN_SUBSCRIBERS } from "@/lib/icp/audience";
import {
  channelEmbeddingText,
  embedText,
  embeddingContentHash,
  EMBED_DIMS,
} from "@/lib/icp/embed";
import { activeSince } from "@/lib/youtube/qualify";
import { isSpecificLanguageChoice, LANGUAGE_READ_VERSION } from "@/lib/youtube/spoken-language";

export function vectorLiteral(vector: number[]): Prisma.Sql {
  const body = vector
    .slice(0, EMBED_DIMS)
    .map((value) => (Number.isFinite(value) ? value.toFixed(8) : "0"))
    .join(",");
  return Prisma.raw(`'[${body}]'::vector`);
}

function countryCodes(codes: string[]): string[] {
  return codes
    .map((code) => code.trim().toUpperCase())
    .filter((code, index, list) => /^[A-Z]{2}$/.test(code) && list.indexOf(code) === index);
}

function languageCodes(codes: string[]): string[] {
  return codes
    .map((code) => code.trim().toLowerCase())
    .filter((code, index, list) => /^[a-z]{2,8}$/.test(code) && list.indexOf(code) === index);
}

function catalogWhere(input: {
  countries: string[];
  languages: string[];
  settledLanguage?: boolean;
  excludeCreatorIds: string[];
  requireRecentActivity: boolean;
  model?: string;
}): Prisma.Sql {
  const countries = countryCodes(input.countries);
  const languages = languageCodes(input.languages);
  const excluded = input.excludeCreatorIds.filter(Boolean);
  const countrySql = countries.length
    ? Prisma.sql`(
        c.country IN (${Prisma.join(countries)})
        OR ${Prisma.join(
          countries.map(
            (code) => Prisma.sql`(
              upper(c."contentCountries") = ${code}
              OR upper(c."contentCountries") LIKE ${`${code},%`}
              OR upper(c."contentCountries") LIKE ${`%,${code}`}
              OR upper(c."contentCountries") LIKE ${`%,${code},%`}
            )`,
          ),
          " OR ",
        )}
      )`
    : Prisma.sql`TRUE`;
  const languageSql = isSpecificLanguageChoice(languages)
    ? Prisma.sql`(
        (${Prisma.join(
          languages.map(
            (code) => Prisma.sql`(
              lower(c.language) = ${code}
              OR lower(c.language) LIKE ${`${code},%`}
              OR lower(c.language) LIKE ${`%,${code}`}
              OR lower(c.language) LIKE ${`%,${code},%`}
              OR lower(c.language) LIKE ${`${code}-%`}
              OR lower(c.language) LIKE ${`%,${code}-%`}
            )`,
          ),
          " OR ",
        )})
        OR c."languageCheckedAt" IS NULL
        OR c."languageReadVersion" < ${LANGUAGE_READ_VERSION}
      )`
    : Prisma.sql`TRUE`;
  const settledLanguageSql = input.settledLanguage && isSpecificLanguageChoice(languages)
    ? Prisma.sql`(
        (${Prisma.join(
          languages.map(
            (code) => Prisma.sql`(
              lower(c.language) = ${code}
              OR lower(c.language) LIKE ${`${code},%`}
              OR lower(c.language) LIKE ${`%,${code}`}
              OR lower(c.language) LIKE ${`%,${code},%`}
              OR lower(c.language) LIKE ${`${code}-%`}
              OR lower(c.language) LIKE ${`%,${code}-%`}
            )`,
          ),
          " OR ",
        )})
        AND c."languageCheckedAt" IS NOT NULL
        AND c."languageReadVersion" >= ${LANGUAGE_READ_VERSION}
      )`
    : Prisma.sql`TRUE`;
  const excludedSql = excluded.length
    ? Prisma.sql`c.id NOT IN (${Prisma.join(excluded)})`
    : Prisma.sql`TRUE`;
  const activitySql = input.requireRecentActivity
    ? Prisma.sql`c."lastActiveAt" >= ${activeSince()}`
    : Prisma.sql`TRUE`;
  const modelSql = input.model
    ? Prisma.sql`c.embedding IS NOT NULL AND c."embeddingModel" = ${input.model}`
    : Prisma.sql`c.embedding IS NOT NULL`;
  return Prisma.sql`
    c.hidden = false
    AND c."subscriberVisibility" = 'PUBLIC'::"SubscriberVisibility"
    AND c."subscriberCount" >= ${ICP_MIN_SUBSCRIBERS}
    AND c."subscriberCount" <= ${ICP_MAX_SUBSCRIBERS}
    AND c."channelIcp" IS NOT NULL
    AND ${countrySql}
    AND ${input.settledLanguage && isSpecificLanguageChoice(languages) ? settledLanguageSql : languageSql}
    AND ${excludedSql}
    AND ${activitySql}
    AND ${modelSql}
    AND (
      EXISTS (
        SELECT 1 FROM "EmailContact" email
        WHERE email."creatorId" = c.id
          AND email."emailAddress" <> ''
          AND NOT (
            email."verificationStatus" = 'INVALID'::"EmailVerificationStatus"
            AND email."verificationProvider" = 'gmail-bounce'
          )
      )
      OR (c."instagramUrl" IS NOT NULL AND c."instagramUrl" <> '')
      OR (c."twitterUrl" IS NOT NULL AND c."twitterUrl" <> '')
      OR (c."tiktokUrl" IS NOT NULL AND c."tiktokUrl" <> '')
    )
  `;
}

/**
 * Cosine distance on normalized vectors (`<=>`): 0 is the same text.
 * Channels farther than this from the advertiser domain are not sent to the model.
 * 0.6 is similarity 0.4. On this catalog that line still covers most channels,
 * so the read also stops at the nearest `DOMAIN_NEIGHBORHOOD` under it.
 */
export const MAX_DOMAIN_DISTANCE = 0.6;

/** Nearest channels under `MAX_DOMAIN_DISTANCE` that one catalog step will read. */
export const DOMAIN_NEIGHBORHOOD = 200;

export function isNearDomain(distance: number, max = MAX_DOMAIN_DISTANCE): boolean {
  return Number.isFinite(distance) && distance >= 0 && distance <= max;
}

export type VectorLookup =
  | { status: "hits"; ids: string[]; farthest: number }
  | { status: "none" }
  | { status: "unavailable" }
  /** Vectors exist, but none for the query's model: the query was embedded wrong. */
  | { status: "model-mismatch"; foreign: number };

/**
 * Nearest stored channels for one ICP vector.
 * `unavailable` means the index could not be queried, so the caller may scan.
 * `none` means vectors exist for this filter and none were returned.
 */
export async function nearestStoredCreatorIds(input: {
  vector: number[];
  model: string;
  countries: string[];
  languages: string[];
  settledLanguage?: boolean;
  excludeCreatorIds: string[];
  requireRecentActivity: boolean;
  limit?: number;
  /** Drops channels farther than this cosine distance from the query. */
  maxDistance?: number;
}): Promise<VectorLookup> {
  const where = catalogWhere({ ...input, model: input.model });
  const vector = vectorLiteral(input.vector);
  const limitSql = input.limit && input.limit > 0 ? Prisma.sql`LIMIT ${Math.floor(input.limit)}` : Prisma.empty;
  const distanceSql =
    input.maxDistance != null && Number.isFinite(input.maxDistance)
      ? Prisma.sql`AND (c.embedding <=> ${vector}) <= ${input.maxDistance}`
      : Prisma.empty;
  try {
    const rows = await prisma.$queryRaw<{ id: string; distance: number }[]>(Prisma.sql`
      SELECT c.id, (c.embedding <=> ${vector}) AS distance
      FROM "Creator" c
      WHERE ${where}
      ${distanceSql}
      ORDER BY c.embedding <=> ${vector}
      ${limitSql}
    `);
    if (rows.length > 0) {
      const farthest = Number(rows[rows.length - 1]?.distance);
      return { status: "hits", ids: rows.map((row) => row.id), farthest };
    }
    const present = await prisma.$queryRaw<{ found: boolean }[]>(Prisma.sql`
      SELECT EXISTS(
        SELECT 1 FROM "Creator" c
        WHERE ${where}
      ) AS found
    `);
    if (present[0]?.found) return { status: "none" };
    /* `where` carries the model filter, so `found = false` covers two very
       different states: an empty pool, or a pool whose vectors belong to
       another model. Only the second one means the query itself was embedded
       wrong, and it used to look exactly like "the catalog is empty". */
    const total = await prisma.$queryRaw<{ count: bigint }[]>`
      SELECT count(*) AS count FROM "Creator" c
      WHERE c.embedding IS NOT NULL AND c."embeddingModel" IS DISTINCT FROM ${input.model}
    `;
    const foreign = Number(total[0]?.count ?? 0);
    if (foreign > 0) {
      logger.warn("icp vector search skipped: the catalog has no vector for this model", {
        queryModel: input.model,
        vectorsFromOtherModels: foreign,
        message: "The query text was embedded with a different model than the stored vectors.",
      });
      return { status: "model-mismatch", foreign };
    }
    return { status: "unavailable" };
  } catch (error) {
    logger.warn("icp vector search unavailable", {
      message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
    });
    return { status: "unavailable" };
  }
}

/** One vector write. The literal is a bound parameter so it cannot be spliced into the SQL. */
export async function writeCreatorEmbedding(input: {
  creatorId: string;
  vector: number[];
  model: string;
  hash: string;
}): Promise<void> {
  const literal = `[${input.vector
    .slice(0, EMBED_DIMS)
    .map((value) => (Number.isFinite(value) ? value.toFixed(8) : "0"))
    .join(",")}]`;
  await prisma.$executeRaw`
    UPDATE "Creator"
    SET embedding = CAST(${literal} AS vector),
        "embeddingModel" = ${input.model},
        "embeddingHash" = ${input.hash}
    WHERE id = ${input.creatorId}
  `;
}

/** Write the channel vector when its text changed. A failure leaves the previous vector in place. */
export async function rememberCreatorEmbedding(creatorId: string): Promise<void> {
  const creator = await prisma.creator.findUnique({
    where: { id: creatorId },
    select: {
      channelName: true,
      description: true,
      keywords: true,
      channelIcp: true,
      embeddingModel: true,
      embeddingHash: true,
    },
  });
  if (!creator) return;
  const text = channelEmbeddingText(creator);
  const embedded = await embedText(text);
  const hash = embeddingContentHash(embedded.model, text);
  if (creator.embeddingModel === embedded.model && creator.embeddingHash === hash) return;
  await writeCreatorEmbedding({
    creatorId,
    vector: embedded.vector,
    model: embedded.model,
    hash,
  });
}
