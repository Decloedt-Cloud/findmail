import { logger } from "@/lib/logger";
import type { YouTubeChannel } from "@/lib/youtube/client";

export type ChannelIcp = {
  name: string;
  description: string;
  interests: string[];
  problems: string[];
  goals: string[];
  useCases: string[];
  productCategories: string[];
};

function lines(value: unknown, max: number) {
  if (!Array.isArray(value)) return [];
  const items: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const text = entry.replace(/\s+/g, " ").trim();
    if (text.length < 2 || text.length > 120) continue;
    items.push(text);
    if (items.length >= max) break;
  }
  return items;
}

type ChannelIcpDiagnostic = {
  reason: string;
  fields: string[];
  preview: string;
};

function diagnostic(raw: string, reason: string, fields: string[] = []): ChannelIcpDiagnostic {
  return {
    reason,
    fields: fields.slice(0, 20),
    preview: raw.replace(/\s+/g, " ").trim().slice(0, 240),
  };
}

export function diagnoseChannelIcp(raw: string): { profile: ChannelIcp | null; diagnostic: ChannelIcpDiagnostic | null } {
  if (!raw.trim()) return { profile: null, diagnostic: diagnostic(raw, "empty-response") };
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return { profile: null, diagnostic: diagnostic(raw, "json-object-not-found") };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return { profile: null, diagnostic: diagnostic(raw, "invalid-json") };
  }
  if (!parsed || typeof parsed !== "object") {
    return { profile: null, diagnostic: diagnostic(raw, "json-root-not-object") };
  }
  const root = parsed as Record<string, unknown>;
  const nested = [root.channelIcp, root.channel_icp, root.icp, root.audience, root.profile]
    .find((value) => value && typeof value === "object");
  const record = (nested || root) as Record<string, unknown>;
  const fields = Object.keys(record);
  const rawName = record.name ?? record.audienceName ?? record.audience_name ?? record.title ?? record.who;
  const rawDescription = record.description ?? record.summary ?? record.who;
  const name = typeof rawName === "string" ? rawName.replace(/\s+/g, " ").trim() : "";
  const description = typeof rawDescription === "string" ? rawDescription.replace(/\s+/g, " ").trim() : "";
  if (name.length < 2) {
    return { profile: null, diagnostic: diagnostic(raw, "missing-or-invalid-name", fields) };
  }
  if (description.length < 2) {
    return { profile: null, diagnostic: diagnostic(raw, "missing-or-invalid-description", fields) };
  }
  return {
    profile: {
      name: name.slice(0, 120),
      description: description.slice(0, 500),
      interests: lines(record.interests, 6),
      problems: lines(record.problems, 4),
      goals: lines(record.goals, 4),
      useCases: lines(record.useCases ?? record.use_cases, 4),
      productCategories: lines(record.productCategories ?? record.product_categories, 4),
    },
    diagnostic: null,
  };
}

export function parseChannelIcp(raw: string): ChannelIcp | null {
  return diagnoseChannelIcp(raw).profile;
}

export function readChannelIcp(value: unknown): ChannelIcp | null {
  if (!value || typeof value !== "object") return null;
  return parseChannelIcp(JSON.stringify(value));
}

type ChannelIcpSource = Pick<YouTubeChannel, "id" | "title" | "description" | "keywords" | "country">;

function fallbackChannelIcp(channel: ChannelIcpSource): ChannelIcp {
  const interests = channel.keywords
    .map((keyword) => keyword.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(0, 6);
  const topic = interests.slice(0, 3).join(", ");
  return {
    name: `${channel.title} viewers`.slice(0, 120),
    description: topic
      ? `People who watch ${channel.title} for content about ${topic}.`.slice(0, 500)
      : `People who watch ${channel.title}.`.slice(0, 500),
    interests,
    problems: [],
    goals: [],
    useCases: [],
    productCategories: [],
  };
}

/**
 * A profile, and whether the model actually wrote it.
 *
 * `generated: false` means the reply was missing, unreadable, or the API key was
 * absent: the profile is `fallbackChannelIcp`, built from the channel's own
 * keywords. It is a usable placeholder for a live match, and a fabricated
 * audience when it is stored in the catalog — the caller decides which.
 */
export type ChannelIcpOutcome = {
  profile: ChannelIcp;
  generated: boolean;
};

/**
 * Output ceiling for one profile.
 *
 * 1400 was not enough. The reply carries seven fields, and a French description
 * plus four lists of four items runs past it — the model stopped mid-string, the
 * closing brace never arrived, and `diagnoseChannelIcp` reported that as
 * "json-object-not-found" although the reply was a real profile being cut. The
 * same ceiling explains the empty 200s: with `response_format: json_object` a model
 * that runs out of room has nothing left to emit but padding.
 */
const MAX_TOKENS = 4096;

/** The retry gets more room: on a reply that was readable, the ceiling is the failure. */
const MAX_TOKENS_RETRY = 6000;

/** A larger reply takes longer; the old 25s aborted the runs that needed the room. */
const REQUEST_TIMEOUT_MS = 40_000;

type DeepSeekChoice = {
  message?: { content?: string };
  finish_reason?: string;
};

/** The end of a reply, flattened — truncation is only visible there. */
function tail(raw: string, size = 120): string {
  const flat = raw.replace(/\s+/g, " ").trim();
  return flat.length <= size ? flat : `…${flat.slice(-size)}`;
}

/**
 * Why a 200 reply produced no profile.
 *
 * `finish_reason: "length"` means the model was cut off, not that it answered
 * badly. Naming that "truncated" keeps the log honest, and carrying the tail is
 * what makes it diagnosable: an empty tail on a long `contentLength` is the
 * padding case, not a model that had nothing to say.
 */
function failureOf(content: string, finish: string): ChannelIcpDiagnostic {
  const parsed = diagnoseChannelIcp(content);
  if (!parsed.diagnostic) return diagnostic(content, "unreadable");
  if (finish !== "length") return parsed.diagnostic;
  return {
    reason: content.trim() ? "truncated" : "truncated-whitespace",
    fields: [],
    preview: tail(content),
  };
}

function requestBody(channel: ChannelIcpSource, maxTokens: number): string {
  return JSON.stringify({
    model: process.env.DEEPSEEK_MODEL?.trim() || "deepseek-chat",
    temperature: 0.2,
    max_tokens: maxTokens,
    response_format: { type: "json_object" },
    messages: [
      {
        role: "system",
        content: [
          "You describe who watches a YouTube channel.",
          "Use the channel description and keywords.",
          "name is the audience, not the channel name.",
          "Include problems and goals those viewers have.",
          "Do not invent a product the videos do not mention.",
          /* These are the limits `lines()` and the `.slice(0, 500)` enforce. An
             interest over 120 characters is dropped silently, so the model is
             told the shape that survives instead of wasting the budget on text
             that will be thrown away. */
          "Keep description under 400 characters.",
          "Give at most 3 interests and at most 3 items per list, each under 90 characters.",
          'Return JSON only: {"name":"","description":"","interests":[],"problems":[],"goals":[],"useCases":[],"productCategories":[]}.',
        ].join(" "),
      },
      {
        role: "user",
        content: JSON.stringify({
          name: channel.title,
          country: channel.country,
          description: channel.description.slice(0, 800),
          keywords: channel.keywords.slice(0, 12),
        }),
      },
    ],
  });
}

export async function writeChannelIcpDetailed(channel: ChannelIcpSource): Promise<ChannelIcpOutcome> {
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) return { profile: fallbackChannelIcp(channel), generated: false };
  const url = process.env.DEEPSEEK_API_URL?.trim() || "https://api.deepseek.com/chat/completions";

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: requestBody(channel, attempt === 1 ? MAX_TOKENS : MAX_TOKENS_RETRY),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const body = (await response.json().catch(() => ({}))) as {
        choices?: DeepSeekChoice[];
        /* The provider's own refusal (a malformed request, a context limit).
           Kept for the server log: `http-400` alone does not say what to fix. */
        error?: { message?: string };
      };
      const choice = body.choices?.[0];
      const content = choice?.message?.content ?? "";
      const finish = choice?.finish_reason ?? "";
      const parsed = diagnoseChannelIcp(content);
      if (response.ok && parsed.profile) return { profile: parsed.profile, generated: true };
      const retryable = response.ok || response.status === 429 || response.status >= 500;
      const providerError = typeof body.error?.message === "string" ? body.error.message.slice(0, 300) : "";
      logger.warn(attempt === 1 && retryable ? "channel icp retry" : "channel icp fallback", {
        channelId: channel.id,
        attempt,
        status: response.status,
        ...(finish ? { finish } : {}),
        contentLength: content.length,
        ...(providerError ? { providerError } : {}),
        ...(response.ok
          ? failureOf(content, finish)
          : { reason: `http-${response.status}`, fields: [], preview: parsed.diagnostic?.preview || "" }),
      });
      if (attempt === 1 && retryable) continue;
      return { profile: fallbackChannelIcp(channel), generated: false };
    } catch (error) {
      if (attempt === 1) {
        logger.warn("channel icp retry", { channelId: channel.id, reason: error instanceof Error ? error.name : "request" });
        continue;
      }
      logger.warn("channel icp fallback", { channelId: channel.id, reason: error instanceof Error ? error.name : "request" });
    }
  }
  return { profile: fallbackChannelIcp(channel), generated: false };
}

/**
 * The profile only. Kept for the callers that need something to store on a live
 * match; a catalog writer that must not invent an audience reads
 * `writeChannelIcpDetailed` instead and checks `generated`.
 */
export async function writeChannelIcp(channel: ChannelIcpSource): Promise<ChannelIcp> {
  return (await writeChannelIcpDetailed(channel)).profile;
}
