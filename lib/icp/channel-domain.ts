import { logger } from "@/lib/logger";
import { readChannelIcp, type ChannelIcp } from "@/lib/icp/channel-icp";
import {
  domainProfileFromReply,
  MIN_DOMAIN_CONFIDENCE,
  readDomainProfile,
  type DomainMatchAudit,
  type DomainProfile,
} from "@/lib/icp/domain-types";
import {
  DOMAIN_TAXONOMY_VERSION,
  domainRelationship,
  domainTaxonomyPrompt,
} from "@/lib/icp/domain-taxonomy";

/**
 * Trust thresholds for a stored channel domain:
 * - any score is stored
 * - `CHANNEL_DOMAIN_FILTER_MIN` may skip an unrelated path without a live call
 * - `MIN_DOMAIN_CONFIDENCE` may auto-match or open the neighbor-video path
 */
export const CHANNEL_DOMAIN_FILTER_MIN = 0.7;

export type ChannelDomainSource = {
  id: string;
  title: string;
  description: string;
  keywords: string[];
  channelIcp?: unknown;
};

export function readChannelDomain(value: unknown): DomainProfile | null {
  return readDomainProfile(value, { minConfidence: 0 });
}

export function domainConfidenceTrusted(domain: DomainProfile, min = CHANNEL_DOMAIN_FILTER_MIN) {
  return domain.confidence >= min;
}

function channelDomainInstructions() {
  return [
    "Classify this YouTube channel's own content domain.",
    "Decide from the channel name, the About description, the keywords, and the audience profile.",
    "Recent videos are not evidence.",
    "Choose exactly one path from the canonical taxonomy.",
    "When the niche is identifiable from that profile, set confidence to at least 0.85.",
    "Use a lower confidence only when the profile is genuinely thin or mixed across unrelated niches.",
    "Cite concise evidence from the profile.",
    "Return a single JSON object only. No markdown.",
    'Return JSON only: {"path":"","label":"","evidence":[""],"confidence":0}.',
    `Taxonomy version ${DOMAIN_TAXONOMY_VERSION}:`,
    domainTaxonomyPrompt(),
  ].join("\n");
}

function channelDomainPayload(channel: ChannelDomainSource) {
  const icp = readChannelIcp(channel.channelIcp);
  return {
    name: channel.title,
    description: channel.description.slice(0, 800),
    keywords: channel.keywords.slice(0, 12),
    audience: icp
      ? {
          name: icp.name,
          description: icp.description,
          interests: icp.interests,
          problems: icp.problems,
          goals: icp.goals,
          productCategories: icp.productCategories,
        }
      : null,
  };
}

function shouldRetryDomain(reason: string, status: number) {
  if (status === 429 || status >= 500) return true;
  if (!status || status === 200) {
    return reason === "the reply was not JSON" || reason.startsWith("http-");
  }
  return false;
}

/** Classifies the channel once. Null means the profile was too thin to store. */
export async function writeChannelDomain(channel: ChannelDomainSource): Promise<DomainProfile | null> {
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) return null;
  const model = process.env.DEEPSEEK_MODEL?.trim() || "deepseek-chat";
  const url = process.env.DEEPSEEK_API_URL?.trim() || "https://api.deepseek.com/chat/completions";
  const requestBody = JSON.stringify({
    model,
    temperature: 0,
    max_tokens: 2000,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: channelDomainInstructions() },
      { role: "user", content: JSON.stringify(channelDomainPayload(channel)) },
    ],
  });

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: requestBody,
        signal: AbortSignal.timeout(25_000),
      });
      const body = (await response.json().catch(() => ({}))) as { choices?: { message?: { content?: string } }[] };
      const content = body.choices?.[0]?.message?.content ?? "";
      const read = domainProfileFromReply(content, model, { minConfidence: 0 });
      if (response.ok && read.profile) return read.profile;
      const reason = response.ok ? read.reason || "unreadable" : `http-${response.status}`;
      if (attempt === 1 && shouldRetryDomain(reason, response.status)) {
        logger.warn("channel domain retry", { channelId: channel.id, attempt, reason });
        continue;
      }
      logger.warn("channel domain skipped", {
        channelId: channel.id,
        attempt,
        status: response.status,
        reason,
      });
      return null;
    } catch (error) {
      if (attempt === 1) {
        logger.warn("channel domain retry", {
          channelId: channel.id,
          reason: error instanceof Error ? error.name : "request",
        });
        continue;
      }
      logger.warn("channel domain skipped", {
        channelId: channel.id,
        reason: error instanceof Error ? error.name : "request",
      });
    }
  }
  return null;
}

/** Builds the decision used when a stored domain already matches the advertiser. */
export function decisionFromStoredDomain(
  creatorId: string,
  domain: DomainProfile,
): {
  creatorId: string;
  path: string;
  label: string;
  evidence: string[];
  audienceFit: "strong";
  confidence: number;
} {
  return {
    creatorId,
    path: domain.path,
    label: domain.label,
    evidence: domain.evidence.slice(0, 5),
    audienceFit: "strong",
    confidence: Math.max(domain.confidence, MIN_DOMAIN_CONFIDENCE),
  };
}

/** Automatic keep from a stored channel domain. No live model call. */
export function auditFromStoredDomain(
  advertiserPath: string,
  creatorId: string,
  domain: DomainProfile,
): DomainMatchAudit | null {
  if (domain.confidence < MIN_DOMAIN_CONFIDENCE) return null;
  const relationship = domainRelationship(advertiserPath, domain.path);
  if (relationship !== "same_domain" && relationship !== "direct_subdomain" && relationship !== "compatible") {
    return null;
  }
  const decision = decisionFromStoredDomain(creatorId, domain);
  return {
    taxonomyVersion: DOMAIN_TAXONOMY_VERSION,
    advertiserPath,
    classifier: decision,
    verifier: decision,
    relationship,
    confidence: decision.confidence,
    evidence: decision.evidence,
    model: domain.model || "stored-channel-domain",
    verifiedAt: domain.classifiedAt || new Date().toISOString(),
  };
}

export function channelDomainSourceFromIcp(
  creator: {
    youtubeChannelId: string;
    channelName: string;
    description: string | null;
    keywords: string[];
    channelIcp: unknown;
  },
  icp?: ChannelIcp | null,
): ChannelDomainSource {
  return {
    id: creator.youtubeChannelId,
    title: creator.channelName,
    description: creator.description || "",
    keywords: creator.keywords,
    channelIcp: icp ?? creator.channelIcp,
  };
}
