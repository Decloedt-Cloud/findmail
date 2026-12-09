import "@/lib/load-env";
import { prisma } from "@/lib/db";
import {
  BGE_EMBED_MODEL,
  channelEmbeddingText,
  embeddingContentHash,
  embedWithLocal,
  localEmbedUrl,
  preferredEmbedModel,
} from "@/lib/icp/embed";

/**
 * Does the local service produce vectors the stored catalog can be compared to?
 *
 * The whole plan rests on one claim: `Xenova/bge-base-en-v1.5` and Cloudflare's
 * `@cf/baai/bge-base-en-v1.5` are the same weights, so a query embedded locally
 * lands in the same space as a vector written by Cloudflare. If that is false,
 * `catalogWhere` still finds the rows but every distance is meaningless — the
 * exact silent failure this codebase refuses everywhere else.
 *
 * This reads channels that already carry a Cloudflare BGE vector, rebuilds the
 * same text from `channelEmbeddingText`, embeds it locally, and reports cosine
 * similarity. Anything near 1.0 means the spaces match and no re-embedding is
 * needed. A low figure means the catalog must be rebuilt.
 *
 *   npx tsx scripts/verify-local-embeddings.ts
 *   npx tsx scripts/verify-local-embeddings.ts --sample 200
 *
 * Read-only: nothing is written.
 */

const SAMPLE = (() => {
  const index = process.argv.indexOf("--sample");
  const raw = index >= 0 ? Number(process.argv[index + 1]) : 50;
  return Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), 500) : 50;
})();

/** Below this the two providers are not the same space and the plan is void. */
const MIN_MEAN_COSINE = 0.99;

function cosine(left: number[], right: number[]): number {
  const length = Math.min(left.length, right.length);
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < length; index += 1) {
    dot += left[index] * right[index];
    leftNorm += left[index] * left[index];
    rightNorm += right[index] * right[index];
  }
  if (!leftNorm || !rightNorm) return 0;
  return dot / Math.sqrt(leftNorm * rightNorm);
}

function parseVector(raw: string | null): number[] {
  if (!raw) return [];
  return raw
    .replace(/^\[|\]$/g, "")
    .split(",")
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value));
}

type Row = {
  id: string;
  channelName: string;
  description: string | null;
  keywords: string[];
  channelIcp: unknown;
  embeddingModel: string | null;
  embeddingHash: string | null;
  vector: string | null;
};

async function main() {
  const base = localEmbedUrl();
  if (!base) {
    console.error("EMBEDDINGS_LOCAL_URL is not set, so there is nothing to verify against.");
    process.exit(1);
  }
  if (preferredEmbedModel() !== BGE_EMBED_MODEL) {
    console.error(`preferredEmbedModel() is ${preferredEmbedModel()}, not ${BGE_EMBED_MODEL}.`);
    process.exit(1);
  }

  /* Reachability first, on its own. A failed `fetch` otherwise surfaces as the
     provider error for the batch and reads like a model problem. */
  console.log(`Local service: ${base}`);
  const health = await fetch(`${base}/health`, { signal: AbortSignal.timeout(10_000) })
    .then(async (response) => ({ ok: response.ok, body: await response.text().catch(() => "") }))
    .catch((error: unknown) => ({ ok: false, body: error instanceof Error ? `${error.name}: ${error.message}` : "unknown" }));
  if (!health.ok) {
    console.error(`\nThe local service did not answer ${base}/health.\n  ${health.body.slice(0, 300)}`);
    console.error(
      "\nCheck that the container is up and on the same network:\n"
      + "  docker compose ps embeddings\n"
      + "  docker compose logs embeddings\n"
      + "  docker compose exec -T worker node -e \"fetch(process.env.EMBEDDINGS_LOCAL_URL + '/health').then(r=>r.text()).then(console.log)\"",
    );
    process.exit(1);
  }
  console.log(`Health: ${health.body.slice(0, 200)}\n`);

  const rows = await prisma.$queryRaw<Row[]>`
    SELECT c.id, c."channelName", c.description, c.keywords, c."channelIcp",
           c."embeddingModel", c."embeddingHash", c.embedding::text AS vector
    FROM "Creator" c
    WHERE c.hidden = false
      AND c.embedding IS NOT NULL
      AND c."embeddingModel" = ${BGE_EMBED_MODEL}
      AND c."channelIcp" IS NOT NULL
    ORDER BY random()
    LIMIT ${SAMPLE}
  `;
  if (rows.length === 0) {
    console.error("No channel carries a Cloudflare BGE vector, so compatibility cannot be checked.");
    process.exit(1);
  }

  console.log(`Comparing ${rows.length} stored vector(s) against the local service…\n`);

  let compared = 0;
  let skipped = 0;
  let total = 0;
  let worst = { score: 1, name: "" };

  for (const row of rows) {
    const text = channelEmbeddingText(row);
    /* The hash guards the premise: if the rebuilt text is not the text that
       produced the stored vector, the comparison measures nothing. */
    if (row.embeddingHash && embeddingContentHash(BGE_EMBED_MODEL, text) !== row.embeddingHash) {
      skipped += 1;
      continue;
    }
    const stored = parseVector(row.vector);
    if (stored.length === 0) {
      skipped += 1;
      continue;
    }
    const local = await embedWithLocal([text]);
    if (!local.ok) {
      /* No Cloudflare in the loop: if the local service cannot answer, this is
         the whole result, said plainly instead of as a provider error. */
      console.error(`\nThe local service failed on "${row.channelName.slice(0, 40)}": ${local.reason}`);
      process.exit(1);
    }
    const score = cosine(stored, local.vectors[0]);
    compared += 1;
    total += score;
    if (score < worst.score) worst = { score, name: row.channelName };
    if (score < MIN_MEAN_COSINE) {
      console.log(`  LOW  ${score.toFixed(4)}  ${row.channelName.slice(0, 60)}`);
    }
  }

  if (compared === 0) {
    console.error(`Nothing comparable: ${skipped} row(s) skipped (hash mismatch or empty vector).`);
    process.exit(1);
  }

  const mean = total / compared;
  console.log(`\ncompared=${compared} skipped=${skipped}`);
  console.log(`mean cosine=${mean.toFixed(5)}  worst=${worst.score.toFixed(5)} (${worst.name.slice(0, 60)})`);
  if (mean >= MIN_MEAN_COSINE) {
    console.log("\nSame space. Stored vectors stay valid; no re-embedding needed.");
  } else {
    console.log(`\nBelow ${MIN_MEAN_COSINE}. The providers do not agree — run the catalog backfill before relying on this.`);
    process.exitCode = 2;
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : "verification failed");
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
