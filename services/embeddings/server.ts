/**
 * Local embedding service.
 *
 * The catalog stores 768-dimension vectors from BAAI/bge-base-en-v1.5 — the
 * model Cloudflare hosts as `@cf/baai/bge-base-en-v1.5`. The weights are open
 * source, so the same space can be served here at no cost and with no quota:
 * that is the whole point. A different model, even at the same width, would
 * produce vectors `catalogWhere` cannot compare.
 *
 * Runs as its own container so CPU-heavy inference does not compete with the
 * worker's job loop. `lib/icp/embed.ts` calls it only after Cloudflare fails.
 *
 *   POST /embed  { "texts": ["…"] }  ->  { "model": "…", "vectors": [[…]] }
 *   GET  /health                     ->  { "ok": true, "model": "…" }
 */
import { createServer, type IncomingMessage } from "node:http";
import "@/lib/load-env";
import { logger } from "@/lib/logger";

const PORT = Math.max(1, Number(process.env.EMBEDDINGS_PORT || 3030));
const MODEL = process.env.EMBEDDINGS_MODEL?.trim() || "Xenova/bge-base-en-v1.5";
/** The client batches by 16. A larger request is refused rather than queued. */
const MAX_TEXTS = Math.max(1, Number(process.env.EMBEDDINGS_MAX_TEXTS || 64));
/** The catalog column is vector(768). A model of another width must never answer. */
const EXPECTED_DIMS = 768;

type FeatureExtractor = (
  texts: string[],
  options: { pooling: "cls"; normalize: boolean },
) => Promise<{ tolist: () => number[][] }>;

let extractor: FeatureExtractor | null = null;
let loading: Promise<FeatureExtractor> | null = null;

async function loadExtractor(): Promise<FeatureExtractor> {
  if (extractor) return extractor;
  /* One download, many concurrent callers: the promise is shared so a burst of
     requests does not start three copies of the same model. */
  loading ??= (async () => {
    const startedAt = Date.now();
    logger.info("embedding model loading", { model: MODEL });
    const { pipeline } = await import("@huggingface/transformers");
    const built = await pipeline("feature-extraction", MODEL, {
      dtype: process.env.EMBEDDINGS_DTYPE === "fp32" ? "fp32" : "q8",
    });
    logger.info("embedding model ready", { model: MODEL, ms: Date.now() - startedAt });
    return built as unknown as FeatureExtractor;
  })();
  try {
    extractor = await loading;
    return extractor;
  } catch (error) {
    /* A failed load must stay retryable: a cold container without network
       should recover on the next request instead of caching the failure. */
    loading = null;
    throw error;
  }
}

async function embed(texts: string[]): Promise<number[][]> {
  const model = await loadExtractor();
  const output = await model(texts, { pooling: "cls", normalize: true });
  const vectors = output.tolist();
  for (const vector of vectors) {
    if (!Array.isArray(vector) || vector.length !== EXPECTED_DIMS) {
      throw new Error(`${MODEL} returned ${Array.isArray(vector) ? vector.length : "no"} dimensions, expected ${EXPECTED_DIMS}.`);
    }
  }
  return vectors;
}

function json(status: number, body: unknown) {
  const payload = JSON.stringify(body);
  return { status, payload };
}

async function readBody(stream: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    /* 8 MB is far past 64 short texts; past it the request is abusive. */
    if (size > 8 * 1024 * 1024) throw new Error("request body too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const server = createServer((request, response) => {
  void (async () => {
    const send = (result: { status: number; payload: string }) => {
      response.writeHead(result.status, { "Content-Type": "application/json" });
      response.end(result.payload);
    };
    const url = request.url?.split("?")[0] ?? "/";

    if (request.method === "GET" && url === "/health") {
      return send(json(200, { ok: true, model: MODEL, loaded: extractor !== null }));
    }
    if (request.method !== "POST" || url !== "/embed") {
      return send(json(404, { error: "not found" }));
    }

    let texts: string[];
    try {
      const body = JSON.parse(await readBody(request)) as { texts?: unknown };
      texts = Array.isArray(body.texts)
        ? body.texts.filter((item): item is string => typeof item === "string")
        : [];
    } catch (error) {
      return send(json(400, { error: error instanceof Error ? error.message : "unreadable body" }));
    }
    if (texts.length === 0) return send(json(400, { error: "texts is required" }));
    if (texts.length > MAX_TEXTS) {
      return send(json(413, { error: `at most ${MAX_TEXTS} texts per request` }));
    }

    try {
      const vectors = await embed(texts);
      return send(json(200, { model: MODEL, vectors }));
    } catch (error) {
      logger.error("local embedding failed", {
        model: MODEL,
        texts: texts.length,
        message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
      });
      return send(json(503, { error: error instanceof Error ? error.message : "embedding failed" }));
    }
  })().catch((error) => {
    logger.error("embedding request crashed", {
      message: error instanceof Error ? error.message.slice(0, 300) : "unknown",
    });
    if (!response.headersSent) response.writeHead(500, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "internal error" }));
  });
});

server.listen(PORT, () => {
  logger.info("embedding service listening", { port: PORT, model: MODEL });
});

async function shutdown() {
  server.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
