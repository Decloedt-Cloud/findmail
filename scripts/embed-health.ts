import "../lib/load-env";
import { prisma } from "../lib/db";
import {
  BGE_EMBED_MODEL,
  EmbeddingProviderError,
  embedText,
  preferredEmbedModel,
} from "../lib/icp/embed";

/**
 * Why a run embeds its query with the hash fallback while the catalog holds BGE.
 *
 * Usage:
 *   npx tsx scripts/embed-health.ts
 *
 * `embedWithCloudflare` returns `null` on any failure — missing credentials, a
 * non-200 response, an unparseable body, a timeout — and `embedTexts` turns that
 * `null` into a hashed vector without a word. The caller then searches the index
 * for `embeddingModel = 'findmail-hash-v1'`, finds nothing (the catalog is BGE),
 * gets `unavailable`, and falls back to a keyword scan. The run reports a low
 * match count and nothing anywhere says why.
 *
 * This prints the one fact that fallback destroys: the HTTP status and body.
 * Read-only apart from a single tiny embedding request.
 */

function masked(value: string | undefined): string {
  const trimmed = value?.trim();
  if (!trimmed) return "(absent)";
  if (trimmed.length <= 8) return `${trimmed.slice(0, 2)}… (${trimmed.length} chars)`;
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)} (${trimmed.length} chars)`;
}

async function main() {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const token = process.env.CLOUDFLARE_API_TOKEN?.trim();

  console.log("\nEmbedding health\n");
  console.log(`  preferred model: ${preferredEmbedModel()}`);
  console.log(`  CLOUDFLARE_ACCOUNT_ID: ${masked(account)}`);
  console.log(`  CLOUDFLARE_API_TOKEN:  ${masked(token)}`);

  if (!account || !token) {
    console.log(
      "\n  ⚠ No Cloudflare credentials in this process: every embedding here is the hash fallback.\n" +
        "    If the catalog is BGE, the vector path cannot match a single channel.",
    );
  } else {
    await probe(account, token, "batch of 16 (the backfill shape)", null);
    await probe(account, token, "single string (the query shape)", "technology artificial intelligence");
  }

  let health: { model: string };
  try {
    health = await embedText("technology artificial intelligence general");
    console.log(`\n  embedText() actually returned: ${health.model}`);
  } catch (error) {
    if (error instanceof EmbeddingProviderError) {
      console.log(`\n  ✗ embedText() threw EmbeddingProviderError (as intended): ${error.detail}`);
      console.log(
        "    A match run now skips the stored-channel stage and continues on the live search,\n" +
          "    recording that the catalog was unavailable instead of returning a thin result silently.",
      );
      await reportStoredModels(null);
      return;
    }
    throw error;
  }

  if (await hasEmbeddingColumn()) {
    await reportStoredModels(health.model);
  } else {
    console.log("\n  The Creator.embedding column does not exist here: the vector path is off entirely.");
  }
}

/**
 * Which model the catalog actually holds, and whether a query could read it.
 * `null` means the query never produced a vector, so nothing is comparable.
 */
async function reportStoredModels(queryModel: string | null) {
  if (!(await hasEmbeddingColumn())) {
    console.log("\n  The Creator.embedding column does not exist here: the vector path is off entirely.");
    return;
  }
  const rows = await prisma.$queryRaw<{ model: string | null; count: bigint }[]>`
    SELECT "embeddingModel" AS model, count(*) AS count
    FROM "Creator"
    WHERE embedding IS NOT NULL
    GROUP BY "embeddingModel"
    ORDER BY count(*) DESC
  `;
  console.log("\n  stored vectors by model:");
  for (const row of rows) {
    const mark = queryModel && row.model === queryModel ? "  ← what a query would search" : "";
    console.log(`    ${String(Number(row.count)).padStart(7)}  ${row.model ?? "(null)"}${mark}`);
  }
  if (queryModel == null) {
    console.log("\n  No query vector was produced, so none of these rows is reachable right now.");
    return;
  }
  const compatible = rows
    .filter((row) => row.model === queryModel)
    .reduce((sum, row) => sum + Number(row.count), 0);
  if (compatible === 0) {
    console.log(
      "\n  ⚠ Not one stored vector shares the query's model. `nearestStoredCreatorIds` filters on\n" +
        "    `embeddingModel = query model`, so it returns no rows and reuse degrades to the keyword scan.",
    );
  }
}

async function probe(account: string, token: string, label: string, single: string | null) {
  const payload = single ? single : Array.from({ length: 16 }, (_, index) => `probe ${index}`);
  const body = JSON.stringify({ text: payload });
  const shape = single ? "string" : "array[16]";
  try {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${BGE_EMBED_MODEL}`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body,
        signal: AbortSignal.timeout(20_000),
      },
    );
    const text = await response.text();
    const trimmed = text.length > 400 ? `${text.slice(0, 400)}…` : text;
    console.log(`\n  ${label} — body.text: ${shape}`);
    console.log(`    HTTP ${response.status} ${response.statusText || ""}`.trimEnd());
    console.log(`    ${trimmed.replace(/\s+/g, " ")}`);
    if (response.ok) {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        /* the body is printed above; a parse failure is the finding */
      }
      const data = (parsed as { result?: { data?: unknown } })?.result?.data;
      const dims = Array.isArray(data)
        ? typeof data[0] === "number"
          ? data.length
          : Array.isArray(data[0])
            ? (data[0] as unknown[]).length
            : 0
        : 0;
      console.log(`    parsed vector dimensions: ${dims || "(unparseable)"}`);
    }
  } catch (error) {
    console.log(`\n  ${label} — body.text: ${shape}`);
    console.log(`    request threw: ${error instanceof Error ? `${error.name}: ${error.message}` : "unknown"}`);
  }
}

async function hasEmbeddingColumn(): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ present: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'Creator' AND column_name = 'embedding'
    ) AS present
  `;
  return Boolean(rows[0]?.present);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : "probe failed");
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
