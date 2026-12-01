import { mapPool } from "@/lib/icp/map-pool";
import { logger } from "@/lib/logger";
import {
  MIN_DOMAIN_CONFIDENCE,
  type ChannelDomainDecision,
  type DomainMatchAudit,
  type DomainProfile,
  type RecentPublicVideoEvidence,
} from "@/lib/icp/domain-types";
import { DOMAIN_TAXONOMY_VERSION, domainRelationship } from "@/lib/icp/domain-taxonomy";

/** A neighbor disagreement needs this many recent videos on the campaign subject. */
export const MIN_NEIGHBOR_VIDEOS = 2;

export function campaignSubjectText(snapshot: unknown, domain: DomainProfile): string {
  const parts = [domain.label, ...domain.evidence];
  if (snapshot && typeof snapshot === "object") {
    const record = snapshot as { matchingText?: unknown; request?: unknown };
    if (typeof record.matchingText === "string") parts.push(record.matchingText);
    const request = record.request;
    if (request && typeof request === "object") {
      const row = request as { title?: unknown; description?: unknown };
      if (typeof row.title === "string") parts.push(row.title);
      if (typeof row.description === "string") parts.push(row.description);
    }
  }
  return parts
    .map((part) => part.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n")
    .slice(0, 2000);
}

function isAligned(advertiserPath: string, decision: ChannelDomainDecision) {
  const relationship = domainRelationship(advertiserPath, decision.path);
  return (
    (relationship === "same_domain" || relationship === "direct_subdomain")
    && decision.audienceFit === "strong"
    && decision.confidence >= MIN_DOMAIN_CONFIDENCE
  );
}

function isNeighbor(advertiserPath: string, decision: ChannelDomainDecision) {
  return domainRelationship(advertiserPath, decision.path) === "adjacent"
    && decision.confidence >= MIN_DOMAIN_CONFIDENCE;
}

/**
 * One pass names the advertiser domain. The other names a neighboring domain.
 * A distant domain, or two passes on the same path, is not a rescue.
 */
export function neighborDomainPair(
  advertiserPath: string,
  left: ChannelDomainDecision,
  right: ChannelDomainDecision,
): { aligned: ChannelDomainDecision; neighbor: ChannelDomainDecision } | null {
  if (left.creatorId !== right.creatorId || left.path === right.path) return null;
  if (isAligned(advertiserPath, left) && isNeighbor(advertiserPath, right)) {
    return { aligned: left, neighbor: right };
  }
  if (isAligned(advertiserPath, right) && isNeighbor(advertiserPath, left)) {
    return { aligned: right, neighbor: left };
  }
  return null;
}

export function neighborVideoInstructions(domain: DomainProfile): string {
  return [
    "Decide which recent videos treat the campaign subject and speak to its audience.",
    `The campaign domain is ${domain.path} (${domain.label}).`,
    "The campaign subject and the target audience are in the user message.",
    "A video counts only when it does both: it treats that subject, and it addresses that audience.",
    "One matching video is not enough.",
    "Recent video titles and descriptions are the only evidence.",
    "Return a decision for every channel.",
    'Return JSON only: {"decisions":[{"id":"","videoIds":[""]}]}.',
  ].join("\n");
}

export function parseNeighborVideoReview(
  raw: string,
  videosByCreator: Map<string, Set<string>>,
): Map<string, string[]> {
  const kept = new Map<string, string[]>();
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return kept;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return kept;
  }
  if (!parsed || typeof parsed !== "object") return kept;
  const decisions = (parsed as { decisions?: unknown }).decisions;
  if (!Array.isArray(decisions)) return kept;
  for (const rawDecision of decisions) {
    if (!rawDecision || typeof rawDecision !== "object") continue;
    const decision = rawDecision as { id?: unknown; videoIds?: unknown };
    const id = typeof decision.id === "string" ? decision.id : "";
    const known = videosByCreator.get(id);
    if (!id || !known || kept.has(id) || !Array.isArray(decision.videoIds)) continue;
    const videoIds: string[] = [];
    for (const value of decision.videoIds) {
      if (typeof value !== "string" || !known.has(value) || videoIds.includes(value)) continue;
      videoIds.push(value);
    }
    if (videoIds.length > 0) kept.set(id, videoIds);
  }
  return kept;
}

export type NeighborChannel = {
  id: string;
  aligned: ChannelDomainDecision;
  neighbor: ChannelDomainDecision;
  videos: RecentPublicVideoEvidence[];
};

function neighborAudit(
  domain: DomainProfile,
  channel: NeighborChannel,
  videoIds: string[],
  model: string,
): DomainMatchAudit {
  const titles = channel.videos
    .filter((video) => videoIds.includes(video.id))
    .map((video) => video.title);
  return {
    taxonomyVersion: DOMAIN_TAXONOMY_VERSION,
    advertiserPath: domain.path,
    classifier: channel.aligned,
    verifier: channel.neighbor,
    relationship: "adjacent_videos",
    confidence: Math.min(channel.aligned.confidence, channel.neighbor.confidence),
    evidence: [...new Set([...channel.aligned.evidence, ...titles])].slice(0, 5),
    model,
    verifiedAt: new Date().toISOString(),
  };
}

const VIDEO_BATCH = 40;
const VIDEO_CALLS_AT_ONCE = 4;

async function confirmNeighborBatch(input: {
  advertiserDomain: DomainProfile;
  snapshot: unknown;
  channels: NeighborChannel[];
  apiKey: string;
  model: string;
}): Promise<DomainMatchAudit[]> {
  const videosByCreator = new Map(input.channels.map((channel) => [channel.id, new Set(channel.videos.map((video) => video.id))]));
  const response = await fetch(process.env.DEEPSEEK_API_URL?.trim() || "https://api.deepseek.com/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${input.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: input.model,
      temperature: 0,
      max_tokens: 8000,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: neighborVideoInstructions(input.advertiserDomain) },
        {
          role: "user",
          content: JSON.stringify({
            subject: campaignSubjectText(input.snapshot, input.advertiserDomain),
            channels: input.channels.map((channel) => ({
              id: channel.id,
              videos: channel.videos.map((video) => ({
                id: video.id,
                title: video.title,
                description: video.description,
              })),
            })),
          }),
        },
      ],
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    logger.warn("icp neighbor video pass skipped", { status: response.status });
    return [];
  }
  const body = (await response.json().catch(() => ({}))) as { choices?: { message?: { content?: string } }[] };
  const matched = parseNeighborVideoReview(body.choices?.[0]?.message?.content ?? "", videosByCreator);
  return input.channels.flatMap((channel) => {
    const videoIds = matched.get(channel.id) ?? [];
    return videoIds.length >= MIN_NEIGHBOR_VIDEOS
      ? [neighborAudit(input.advertiserDomain, channel, videoIds, input.model)]
      : [];
  });
}

/** Keep a neighbor disagreement only when two recent videos cover the subject and the audience. */
export async function confirmNeighborVideos(input: {
  advertiserDomain: DomainProfile;
  snapshot: unknown;
  channels: NeighborChannel[];
}): Promise<DomainMatchAudit[]> {
  const ready = input.channels.filter((channel) => channel.videos.length >= MIN_NEIGHBOR_VIDEOS);
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (ready.length === 0 || !apiKey) return [];
  const model = process.env.DEEPSEEK_MODEL?.trim() || "deepseek-chat";
  const batches: NeighborChannel[][] = [];
  for (let index = 0; index < ready.length; index += VIDEO_BATCH) {
    batches.push(ready.slice(index, index + VIDEO_BATCH));
  }
  const reviewed = await mapPool(batches, VIDEO_CALLS_AT_ONCE, (channels) => confirmNeighborBatch({
    advertiserDomain: input.advertiserDomain,
    snapshot: input.snapshot,
    channels,
    apiKey,
    model,
  }));
  return reviewed.flat();
}
