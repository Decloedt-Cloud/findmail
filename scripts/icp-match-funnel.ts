import "../lib/load-env";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/db";
import { ICP_MAX_SUBSCRIBERS, ICP_MIN_SUBSCRIBERS } from "../lib/icp/audience";
import { preferredEmbedModel } from "../lib/icp/embed";
import { activeSince } from "../lib/youtube/qualify";
import { isSpecificLanguageChoice, LANGUAGE_READ_VERSION } from "../lib/youtube/spoken-language";

/**
 * Where the catalog actually thins out before a channel can ever be matched.
 *
 * Usage:
 *   npx tsx scripts/icp-match-funnel.ts
 *   npx tsx scripts/icp-match-funnel.ts --countries=FR,BE --languages=fr
 *
 * A match run reports "3 matched, 140 inspected". Those two numbers cannot be
 * compared to the catalog: the 140 are one search's window, and every row
 * behind them had to pass a fixed series of filters first. An ICP run that keeps
 * 3 of 140 looks like a strict classifier, and is often a catalog with almost
 * nothing left to match.
 *
 * So this prints the same stages `catalogWhere` applies, in the same order, as
 * cumulative counts — each line is strictly the previous one plus one filter.
 * The smallest line is the ceiling: no search, threshold or model change can
 * propose more channels than reach the last stage.
 *
 * Read-only. It writes nothing and calls no API.
 */

function flag(name: string): string | undefined {
  const arg = process.argv.find((value) => value.startsWith(`--${name}=`));
  return arg?.slice(name.length + 3);
}

function codes(value: string | undefined): string[] {
  return [...new Set(
    (value ?? "")
      .split(/[^A-Za-z]+/)
      .map((code) => code.trim().slice(0, 2).toUpperCase())
      .filter((code) => code.length === 2),
  )];
}

const countries = codes(flag("countries"));
const languageCodes = codes(flag("languages")).map((code) => code.toLowerCase());

/**
 * Country: the declared channel country, or the countries its texts state —
 * the same OR `catalogWhere` builds. A request without a country adds nothing.
 */
function countrySql(): Prisma.Sql {
  if (countries.length === 0) return Prisma.sql`TRUE`;
  return Prisma.sql`(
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
  )`;
}

/** Language: a stored code, or a channel not read at the current rules yet. */
function languageSql(): Prisma.Sql {
  if (!isSpecificLanguageChoice(languageCodes)) return Prisma.sql`TRUE`;
  return Prisma.sql`(
    (${Prisma.join(
      languageCodes.map(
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
  )`;
}

/** Contact: one usable email, or a filled social. Same bar as `USABLE_CONTACT`. */
const contactSql = Prisma.sql`(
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
)`;

type Stage = {
  label: string;
  sql: Prisma.Sql;
  /** What this filter removes, in the words of the data. */
  note: string;
};

function stages(model: string, hasEmbedding: boolean): Stage[] {
  const visible = Prisma.sql`NOT c.hidden`;
  const band = Prisma.sql`${visible}
    AND c."subscriberVisibility" = 'PUBLIC'::"SubscriberVisibility"
    AND c."subscriberCount" >= ${ICP_MIN_SUBSCRIBERS}
    AND c."subscriberCount" <= ${ICP_MAX_SUBSCRIBERS}`;
  const withIcp = Prisma.sql`${band} AND c."channelIcp" IS NOT NULL`;
  const withContact = Prisma.sql`${withIcp} AND ${contactSql}`;
  const active = Prisma.sql`${withContact} AND c."lastActiveAt" >= ${activeSince()}`;
  const placed = Prisma.sql`${active} AND ${countrySql()} AND ${languageSql()}`;
  const embedded = Prisma.sql`${placed} AND c.embedding IS NOT NULL`;
  const base: Stage[] = [
    { label: "catalog", sql: Prisma.sql`TRUE`, note: "every row in Creator" },
    { label: "visible", sql: visible, note: "hidden = false" },
    {
      label: "in band",
      sql: band,
      note: `PUBLIC and ${ICP_MIN_SUBSCRIBERS}–${ICP_MAX_SUBSCRIBERS} subscribers`,
    },
    { label: "channel ICP", sql: withIcp, note: "channelIcp was written" },
    { label: "usable contact", sql: withContact, note: "email / Instagram / X / TikTok" },
    {
      label: "active 3 months",
      sql: active,
      note: `lastActiveAt >= ${activeSince().toISOString().slice(0, 10)}`,
    },
    {
      label: "country + language",
      sql: placed,
      note: countries.length || languageCodes.length
        ? `${countries.join(",") || "any country"} · ${languageCodes.join(",") || "any language"}`
        : "nothing requested — no filter applied",
    },
  ];
  /* Without the column there is no vector path at all: reuse falls back to a
     full scan on topic words, which is a different engine. Say so instead of
     printing a stage the database cannot evaluate. */
  if (!hasEmbedding) return base;
  return [
    ...base,
    { label: "embedded", sql: embedded, note: "a vector exists (the catalog reuse path)" },
    {
      label: "current model",
      sql: Prisma.sql`${embedded} AND c."embeddingModel" = ${model}`,
      note: `embeddingModel = ${model}`,
    },
  ];
}

/** The vector column is created by a migration; a database without it cannot run the reuse path. */
async function hasEmbeddingColumn(): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ present: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'Creator' AND column_name = 'embedding'
    ) AS present
  `;
  return Boolean(rows[0]?.present);
}

async function count(where: Prisma.Sql): Promise<number> {
  const rows = await prisma.$queryRaw<{ count: bigint }[]>(
    Prisma.sql`SELECT count(*) AS count FROM "Creator" c WHERE ${where}`,
  );
  return Number(rows[0]?.count ?? 0);
}

function pad(value: string, width: number) {
  return value.length >= width ? value : value + " ".repeat(width - value.length);
}

function padLeft(value: string, width: number) {
  return value.length >= width ? value : " ".repeat(width - value.length) + value;
}

async function main() {
  const model = preferredEmbedModel();
  const hasEmbedding = await hasEmbeddingColumn();
  const plan = stages(model, hasEmbedding);

  const counts: number[] = [];
  for (const stage of plan) counts.push(await count(stage.sql));

  const width = Math.max(...plan.map((stage) => stage.label.length), 16);
  console.log(`\nICP match funnel — embedding model of this environment: ${model}\n`);
  if (!hasEmbedding) {
    console.log(
      "  The Creator.embedding column does not exist here (migration 20261123190000_creator_embedding" +
        " not applied).\n  The catalog reuse path cannot run: every search falls back to a full scan on topic words.\n",
    );
  }
  let previous: number | null = null;
  for (let index = 0; index < plan.length; index += 1) {
    const value = counts[index];
    const drop = previous != null ? previous - value : 0;
    const share = counts[0] > 0 ? ((value / counts[0]) * 100).toFixed(1) : "0.0";
    console.log(
      `  ${pad(plan[index].label, width)}  ${padLeft(value.toLocaleString("en-US"), 9)}  ${padLeft(`${share}%`, 6)}` +
        (previous != null ? `  ${drop > 0 ? `−${drop.toLocaleString("en-US")}` : "—"}` : ""),
    );
    console.log(`  ${" ".repeat(width)}  ${plan[index].note}`);
    previous = value;
  }

  /* A vector written by another model is not read by this one: the reuse path
     only queries rows of the current model, and a half-switched catalog silently
     shrinks the neighborhood. This is the one drop that looks like a bug. */
  const models = hasEmbedding
    ? await prisma.creator.groupBy({
        by: ["embeddingModel"],
        _count: { _all: true },
        where: { embeddingModel: { not: null } },
      })
    : [];
  if (models.length > 0) {
    console.log("\n  vectors by model:");
    for (const row of models.sort((left, right) => right._count._all - left._count._all)) {
      const mark = row.embeddingModel === model ? "  ← this environment" : "";
      console.log(`    ${padLeft(row._count._all.toLocaleString("en-US"), 9)}  ${row.embeddingModel}${mark}`);
    }
  }

  const ceiling = counts[counts.length - 1];
  const matchable = counts[4];
  console.log(
    `\n  ceiling: ${ceiling.toLocaleString("en-US")} channel(s) can be matched` +
      (hasEmbedding ? " with the current embedding model" : "") +
      ` (${matchable.toLocaleString("en-US")} after the contact bar).` +
      "\n  A run that reports \"N inspected\" is a search window inside this pool, not the pool.",
  );
  if (ceiling < matchable / 2) {
    console.log("  More than half the matchable pool is lost to activity or embeddings: fix the catalog before widening any threshold.");
  }
  const modelLoss = hasEmbedding ? counts[counts.length - 2] - counts[counts.length - 1] : 0;
  if (modelLoss > 0) {
    console.log(
      `  ${modelLoss.toLocaleString("en-US")} channel(s) have a vector from another model: the reuse path cannot see them.` +
        " Run the backfill for the current model.",
    );
  }
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "funnel check failed");
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
