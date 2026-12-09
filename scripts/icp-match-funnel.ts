import "../lib/load-env";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/db";
import { ICP_MAX_SUBSCRIBERS, ICP_MIN_SUBSCRIBERS } from "../lib/icp/audience";
import { preferredEmbedModel } from "../lib/icp/embed";
import { ACTIVE_WINDOW_LABEL, activeSince } from "../lib/youtube/qualify";
import { isSpecificLanguageChoice, LANGUAGE_READ_VERSION } from "../lib/youtube/spoken-language";

/**
 * Where the catalog actually thins out before a channel can ever be matched.
 *
 * Usage:
 *   npx tsx scripts/icp-match-funnel.ts
 *   npx tsx scripts/icp-match-funnel.ts --countries=FR,BE --languages=fr
 *   npx tsx scripts/icp-match-funnel.ts --brand-icp=cmxevcx5a0004pp0j6t7n4q7h
 *
 * `--brand-icp` measures the one number a run never printed: how far the
 * brand's own domain embedding is from the catalog it searched. `catalogWhere`
 * drops every channel beyond `MAX_DOMAIN_DISTANCE` (0.6 cosine), so a brand
 * whose nearest channel sits at 0.7 gets no catalog reuse at all — and the run
 * then looks like a strict classifier when it is an unreachable threshold.
 * That comparison only holds while the brand text and the channel vectors come
 * from the same embedding model, so both are reported.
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
      label: `active ${ACTIVE_WINDOW_LABEL}`,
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

/**
 * How far this brand's domain text is from the catalog it would search.
 *
 * `MAX_DOMAIN_DISTANCE` is a hard cutoff inside the SQL, so a brand beyond it
 * gets `status: "none"` and zero reuse — with no error anywhere. Measuring the
 * distance distribution is the only way to separate "the classifier is too
 * strict" from "the catalog was never reachable from this brand".
 */
async function brandDistance(brandIcpId: string, eligible: Prisma.Sql, model: string) {
  const { readDomainProfile } = await import("../lib/icp/domain-types");
  const { catalogQueryText } = await import("../lib/icp/reuse");
  const { embedText, EmbeddingProviderError } = await import("../lib/icp/embed");
  const { MAX_DOMAIN_DISTANCE } = await import("../lib/icp/vector-search");

  const row = await prisma.brandIcp.findUnique({
    where: { id: brandIcpId },
    select: { id: true, brandName: true, domainProfile: true, searchQueries: true, matchedChannelCount: true },
  });
  if (!row) {
    console.log(`\n  --brand-icp ${brandIcpId}: no BrandIcp row with that id.`);
    return;
  }
  const domain = readDomainProfile(row.domainProfile);
  console.log(`\n  brand: ${row.brandName} — matched ${row.matchedChannelCount}, ${row.searchQueries.length} stored query/queries`);
  if (row.searchQueries.length > 0) {
    for (const query of row.searchQueries.slice(0, 8)) console.log(`    query: ${query}`);
  }
  if (!domain) {
    console.log(
      "  no readable domain profile on this row: the run had no advertiser domain, so the\n" +
        "  vector path could not have been used at all. Check `domainProfile` / `domainInputHash`.",
    );
    return;
  }
  console.log(`  domain: ${domain.path} (${domain.label}) at confidence ${domain.confidence}`);

  const text = catalogQueryText(domain);
  let embedded: { model: string; vector: number[] };
  try {
    embedded = await embedText(text);
  } catch (error) {
    if (error instanceof EmbeddingProviderError) {
      console.log(
        `\n  ✗ the brand domain could not be embedded: ${error.detail}\n` +
          "    The query vector is therefore unavailable. A match run would skip the stored-channel\n" +
          "    stage, continue on the live search, and log this reason.",
      );
      return;
    }
    throw error;
  }
  console.log(`  domain embedded with: ${embedded.model}`);
  if (embedded.model !== model) {
    console.log(
      `  ⚠ the catalog vectors are ${model} and this text was embedded as ${embedded.model}: the two are not\n` +
        "    comparable, so every distance below is meaningless. Fix the embedding provider before reading further.",
    );
    return;
  }

  const vector = `[${embedded.vector.map((value) => (Number.isFinite(value) ? value.toFixed(8) : "0")).join(",")}]`;
  const stats = await prisma.$queryRaw<
    {
      total: number;
      at: number;
      min_d: number | null;
      p10: number | null;
      p50: number | null;
    }[]
  >(Prisma.sql`
    WITH dist AS (
      SELECT (c.embedding <=> CAST(${vector} AS vector)) AS d
      FROM "Creator" c
      WHERE ${eligible}
    )
    SELECT count(*)::int AS total,
           count(*) FILTER (WHERE d <= ${MAX_DOMAIN_DISTANCE})::int AS at,
           min(d)::float8 AS min_d,
           percentile_cont(0.10) WITHIN GROUP (ORDER BY d)::float8 AS p10,
           percentile_cont(0.50) WITHIN GROUP (ORDER BY d)::float8 AS p50
    FROM dist
  `);
  const stat = stats[0];
  if (!stat || stat.total === 0) {
    console.log("  no eligible channel carries a comparable vector: nothing to measure.");
    return;
  }
  console.log(
    `\n  nearest eligible channel: ${stat.min_d?.toFixed(3)}   median: ${stat.p50?.toFixed(3)}` +
      `   (cutoff ${MAX_DOMAIN_DISTANCE})`,
  );
  const band = await prisma.$queryRaw<{ d: number; within: number }[]>(Prisma.sql`
    SELECT cutoff::float8 AS d, count(*) FILTER (WHERE dist.d <= cutoff)::int AS within
    FROM (
      SELECT (c.embedding <=> CAST(${vector} AS vector)) AS d
      FROM "Creator" c
      WHERE ${eligible}
    ) dist
    CROSS JOIN (VALUES (0.4), (0.5), (0.6), (0.7), (0.8), (0.9)) AS bounds(cutoff)
    GROUP BY cutoff
    ORDER BY cutoff
  `);
  for (const row of band) {
    const mark = Math.abs(row.d - MAX_DOMAIN_DISTANCE) < 1e-9 ? "  ← current cutoff" : "";
    console.log(`    ≤ ${row.d.toFixed(1)}  ${padLeft(row.within.toLocaleString("en-US"), 7)}${mark}`);
  }
  if (stat.at === 0) {
    console.log(
      "\n  ⚠ NOT ONE channel is under the cutoff. `catalogWhere` returns nothing, reuse is 0, and the run\n" +
        "    falls back to the live YouTube search. This is the 140 — not the domain gate, not the classifier.",
    );
  } else if (stat.at < 50) {
    console.log(
      `\n  Only ${stat.at} channel(s) reach the vector path: the neighborhood is thinner than the cutoff allows.`,
    );
  }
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

  const brandIcpId = flag("brand-icp");
  if (brandIcpId) {
    if (!hasEmbedding) {
      console.log("\n  --brand-icp ignored: there is no vector column to measure distances against.");
    } else {
      /* The last stage is the pool `catalogWhere` actually queries, so the
         distribution is measured on the same rows the run would have seen. */
      await brandDistance(brandIcpId, plan[plan.length - 1].sql, model);
    }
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
