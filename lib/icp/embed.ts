import { createHash } from "node:crypto";
import { readChannelIcp } from "@/lib/icp/channel-icp";
import { logger } from "@/lib/logger";

export const EMBED_DIMS = 768;
export const HASHED_EMBED_MODEL = "findmail-hash-v1";
export const BGE_EMBED_MODEL = "@cf/baai/bge-base-en-v1.5";

/**
 * The provider was configured and then failed.
 *
 * A hashed vector is not a degraded result here: it lives in another space, so
 * `catalogWhere` (which filters on `embeddingModel`) finds nothing. Whoever
 * catches this decides what the run does; `catalog reuse` skips its stage and
 * lets the live search answer, while recording `message` for the operator.
 * `detail` carries the technical cause and never reaches the user interface.
 */
export class EmbeddingProviderError extends Error {
  constructor(message: string, readonly detail: string) {
    super(message);
    this.name = "EmbeddingProviderError";
  }
}

/**
 * The query was embedded, but under a model the catalog does not hold.
 *
 * This is the same silent failure as `EmbeddingProviderError` reached the other
 * way: a container without the Cloudflare variables embeds with the hash while
 * every stored vector is BGE. The vector path then finds nothing and reuse falls
 * back to a keyword scan — a handful of matches for a catalog of thousands.
 */
export class EmbeddingModelMismatchError extends Error {
  constructor(message: string, readonly detail: string) {
    super(message);
    this.name = "EmbeddingModelMismatchError";
  }
}

export function preferredEmbedModel(): string {
  return process.env.CLOUDFLARE_ACCOUNT_ID?.trim() && process.env.CLOUDFLARE_API_TOKEN?.trim()
    ? BGE_EMBED_MODEL
    : HASHED_EMBED_MODEL;
}

export function l2Normalize(values: number[]): number[] {
  let sum = 0;
  for (const value of values) sum += value * value;
  const norm = Math.sqrt(sum);
  if (!norm) return values.map(() => 0);
  return values.map((value) => value / norm);
}

/** Deterministic bag-of-words vector. Used when Cloudflare embeddings are not configured. */
export function hashedEmbedding(text: string, dims = EMBED_DIMS): number[] {
  const vec = new Array<number>(dims).fill(0);
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9àâäéèêëïîôùûüç]+/i)
    .map((token) => token.trim())
    .filter((token) => token.length > 2);
  for (const token of tokens) {
    const digest = createHash("sha256").update(token).digest();
    const index = digest.readUInt32BE(0) % dims;
    const sign = digest.readUInt32BE(4) % 2 === 0 ? 1 : -1;
    vec[index] += sign;
  }
  return l2Normalize(vec);
}

export function embeddingContentHash(model: string, text: string): string {
  return createHash("sha256").update(model).update("\0").update(text).digest("hex");
}

function lineList(values: string[]): string {
  return values.map((value) => value.replace(/\s+/g, " ").trim()).filter(Boolean).join(", ");
}

/** The text a stored channel is embedded from. The same words rebuild the same vector. */
export function channelEmbeddingText(creator: {
  channelName: string;
  description: string | null;
  keywords: string[];
  channelIcp: unknown;
}): string {
  const icp = readChannelIcp(creator.channelIcp);
  const lines = [
    `Channel: ${creator.channelName}`,
    creator.description ? `Description: ${creator.description.replace(/\s+/g, " ").trim()}` : "",
    creator.keywords.length ? `Keywords: ${lineList(creator.keywords)}` : "",
  ];
  if (icp) {
    lines.push(
      `Audience: ${icp.name}`,
      `Audience description: ${icp.description}`,
      icp.interests.length ? `Interests: ${lineList(icp.interests)}` : "",
      icp.problems.length ? `Problems: ${lineList(icp.problems)}` : "",
      icp.goals.length ? `Goals: ${lineList(icp.goals)}` : "",
      icp.useCases.length ? `Use cases: ${lineList(icp.useCases)}` : "",
      icp.productCategories.length ? `Product categories: ${lineList(icp.productCategories)}` : "",
    );
  }
  return lines.filter(Boolean).join("\n").slice(0, 8000);
}

function parseCfVectors(payload: unknown, expected: number): number[][] | null {
  if (!payload || typeof payload !== "object") return null;
  const data = (payload as { result?: { data?: unknown } }).result?.data;
  if (!Array.isArray(data) || !data.length) return null;
  if (typeof data[0] === "number") {
    const vec = data as number[];
    return vec.length ? [l2Normalize(vec)] : null;
  }
  const rows: number[][] = [];
  for (const row of data) {
    if (!Array.isArray(row) || !row.every((item) => typeof item === "number")) return null;
    rows.push(l2Normalize(row as number[]));
  }
  return rows.length === expected ? rows : null;
}

async function embedWithCloudflare(
  texts: string[],
): Promise<{ ok: true; vectors: number[][] } | { ok: false; reason: string }> {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const token = process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (!account || !token) return { ok: false, reason: "Cloudflare credentials are not configured" };
  if (!texts.length) return { ok: false, reason: "nothing to embed" };
  try {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${BGE_EMBED_MODEL}`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ text: texts.length === 1 ? texts[0] : texts }),
        signal: AbortSignal.timeout(20_000),
      },
    );
    if (!response.ok) {
      /* The body names the cause (quota, revoked token, wrong account). Keeping
         only the status turned every one of them into the same silent `null`. */
      const detail = (await response.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 300);
      return { ok: false, reason: `HTTP ${response.status} from the embedding provider: ${detail}` };
    }
    const parsed = parseCfVectors(await response.json(), texts.length);
    if (!parsed) return { ok: false, reason: "the embedding provider returned an unreadable vector payload" };
    return { ok: true, vectors: parsed };
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : "unknown";
    return { ok: false, reason: `the embedding request failed: ${message}` };
  }
}

export async function embedTexts(texts: string[]): Promise<{ model: string; vectors: number[][] }> {
  const clean = texts.map((text) => text.replace(/\s+/g, " ").trim() || "empty");
  if (preferredEmbedModel() === BGE_EMBED_MODEL) {
    const batches: number[][] = [];
    for (let index = 0; index < clean.length; index += 16) {
      const slice = clean.slice(index, index + 16);
      const remote = await embedWithCloudflare(slice);
      if (!remote.ok) {
        /* Credentials are configured, so the hash is not the intended model: it
           is a different space than the stored vectors. Writing it would make
           every downstream comparison meaningless without an error, so this
           stops instead. `reason` carries the status and body; `message` stays
           readable on the job screen. */
        logger.error("embedding provider unavailable", {
          reason: remote.reason,
          expected: BGE_EMBED_MODEL,
          texts: clean.length,
        });
        throw new EmbeddingProviderError(
          "We couldn't search the stored channels because the search service is unavailable right now.",
          remote.reason,
        );
      }
      batches.push(...remote.vectors);
    }
    return { model: BGE_EMBED_MODEL, vectors: batches };
  }
  /* No provider configured: the hash *is* the catalog's model, so it compares. */
  return { model: HASHED_EMBED_MODEL, vectors: clean.map((text) => hashedEmbedding(text)) };
}

export async function embedText(text: string): Promise<{ model: string; vector: number[] }> {
  const { model, vectors } = await embedTexts([text]);
  return { model, vector: vectors[0] };
}
