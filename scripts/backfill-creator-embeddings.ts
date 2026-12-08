import { prisma } from "@/lib/db";
import { channelEmbeddingText, EmbeddingProviderError, embedTexts, embeddingContentHash, preferredEmbedModel } from "@/lib/icp/embed";
import { writeCreatorEmbedding } from "@/lib/icp/vector-search";

/**
 * Re-embed the channels the catalog reuse path cannot read.
 *
 * Usage:
 *   npx tsx scripts/backfill-creator-embeddings.ts --dry-run
 *   npx tsx scripts/backfill-creator-embeddings.ts            # only what is stale
 *   npx tsx scripts/backfill-creator-embeddings.ts --rebuild  # every channel
 *
 * "Stale" is three states the vector search cannot use:
 *   - `embedding` is NULL (the model name was written, the vector never was)
 *   - `embeddingModel` is another model (a `findmail-hash-v1` vector lives in a
 *     different space: a BGE query cannot be compared to it at all)
 *   - `embeddingHash` is NULL (nothing records what text produced the vector)
 *
 * The previous filter was `embeddingHash = null OR embeddingModel = null`, which
 * selects nothing once every row carries a model name — including rows whose
 * vector belongs to the old model, the case this script exists to repair. So the
 * target set is read in SQL, where a NULL vector can actually be tested.
 */

const rebuild = process.argv.includes("--rebuild");
const dryRun = process.argv.includes("--dry-run");
const model = preferredEmbedModel();

const BATCH = 16;

async function hasEmbeddingColumn(): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ present: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'Creator' AND column_name = 'embedding'
    ) AS present
  `;
  return Boolean(rows[0]?.present);
}

type Target = {
  id: string;
  youtubeChannelId: string;
  channelName: string;
  description: string | null;
  keywords: string[];
  channelIcp: unknown;
  embeddingModel: string | null;
  hasVector: boolean;
};

/**
 * The rows to embed, read with one query so a NULL vector and a foreign model
 * are both expressed. `--rebuild` keeps every row, which is how a new embedding
 * provider is rolled out to a catalog that is already complete.
 */
async function targets(): Promise<Target[]> {
  if (rebuild) {
    return prisma.creator.findMany({
      select: {
        id: true,
        youtubeChannelId: true,
        channelName: true,
        description: true,
        keywords: true,
        channelIcp: true,
        embeddingModel: true,
      },
      orderBy: { updatedAt: "desc" },
    }).then((rows) => rows.map((row) => ({ ...row, hasVector: true })));
  }
  const rows = await prisma.$queryRaw<{ id: string; hasVector: boolean }[]>`
    SELECT id, embedding IS NOT NULL AS "hasVector"
    FROM "Creator"
    WHERE embedding IS NULL
       OR "embeddingModel" IS DISTINCT FROM ${model}
       OR "embeddingHash" IS NULL
    ORDER BY "updatedAt" DESC
  `;
  if (rows.length === 0) return [];
  const wanted = rows.map((row) => row.id);
  const vectorById = new Map(rows.map((row) => [row.id, row.hasVector]));
  const creators = await prisma.creator.findMany({
    where: { id: { in: wanted } },
    select: {
      id: true,
      youtubeChannelId: true,
      channelName: true,
      description: true,
      keywords: true,
      channelIcp: true,
      embeddingModel: true,
    },
  });
  const order = new Map(wanted.map((id, index) => [id, index]));
  return creators
    .sort((left, right) => (order.get(left.id) ?? -1) - (order.get(right.id) ?? -1))
    .map((row) => ({ ...row, hasVector: vectorById.get(row.id) ?? false }));
}

function reasonFor(row: Target): string {
  const stored = row.embeddingModel?.trim() || null;
  /* A vector in another space is not a missing vector: the row is readable in
     SQL and only the model column says why the reuse query skips it. Reporting
     both as "missing" hid the one fact this backfill exists to fix. */
  if (!row.hasVector) {
    return stored ? `no vector stored (${stored})` : "no vector stored";
  }
  if (stored !== model) return `other model: ${stored ?? "none"} → ${model}`;
  return "forced by --rebuild";
}

async function main() {
  if (!(await hasEmbeddingColumn())) {
    throw new Error(
      "The Creator.embedding column does not exist: apply migration 20261123190000_creator_embedding first (prisma migrate deploy).",
    );
  }
  const creators = await targets();
  console.log(`${creators.length} channel(s) to embed with ${model}`);
  if (creators.length === 0) {
    console.log("nothing stale: every channel already carries a vector for this model.");
    return;
  }
  const reasons = new Map<string, number>();
  for (const row of creators) {
    const reason = reasonFor(row);
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  for (const [reason, count] of [...reasons.entries()].sort((left, right) => right[1] - left[1])) {
    console.log(`  ${count.toString().padStart(6)}  ${reason}`);
  }
  if (dryRun) {
    console.log("dry run: nothing written. Drop --dry-run to embed.");
    return;
  }

  let saved = 0;
  let skipped = 0;
  for (let index = 0; index < creators.length; index += BATCH) {
    const slice = creators.slice(index, index + BATCH);
    const texts = slice.map((creator) => channelEmbeddingText(creator));
    const embedded = await embedTexts(texts);
    for (let row = 0; row < slice.length; row += 1) {
      const creator = slice[row];
      const vector = embedded.vectors[row];
      if (!vector) continue;
      const hash = embeddingContentHash(embedded.model, texts[row]);
      try {
        await writeCreatorEmbedding({
          creatorId: creator.id,
          vector,
          model: embedded.model,
          hash,
        });
        saved += 1;
      } catch (error) {
        skipped += 1;
        const message = error instanceof Error ? error.message.split("\n")[0] : "unknown";
        console.error(`skipped ${creator.youtubeChannelId}: ${message}`);
      }
    }
    console.log(`progress ${Math.min(index + slice.length, creators.length)}/${creators.length}`);
  }
  console.log(`done: ${saved} saved, ${skipped} skipped`);
  /* A provider that silently falls back to the hashed embedding would report
     success while writing vectors the catalog cannot compare with the query. */
  if (await preferredEmbedModel() === model && saved > 0) {
    const left = await prisma.$queryRaw<{ count: bigint }[]>`
      SELECT count(*) AS count FROM "Creator"
      WHERE embedding IS NULL OR "embeddingModel" IS DISTINCT FROM ${model}
    `;
    console.log(`still without a ${model} vector: ${Number(left[0]?.count ?? 0)}`);
  }
}

main()
  .catch((error) => {
    /* An aborted backfill is the right outcome: writing hash vectors over a
       BGE catalog would look like success and break every future query. */
    if (error instanceof EmbeddingProviderError) {
      console.error(`backfill stopped: ${error.message}`);
      console.error(`  provider said: ${error.detail}`);
    } else {
      console.error(error instanceof Error ? error.message : "backfill failed");
    }
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
