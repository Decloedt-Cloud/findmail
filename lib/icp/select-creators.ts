import { readChannelIcp } from "@/lib/icp/channel-icp";
import { confirmNeighborVideos, neighborDomainPair } from "@/lib/icp/neighbor-videos";
import { logger } from "@/lib/logger";
import {
  MIN_DOMAIN_CONFIDENCE,
  readRecentPublicVideos,
  type ChannelDomainDecision,
  type DomainMatchAudit,
  type DomainProfile,
} from "@/lib/icp/domain-types";
import {
  DOMAIN_TAXONOMY_VERSION,
  domainRelationship,
  domainTaxonomyPrompt,
  isDomainPath,
} from "@/lib/icp/domain-taxonomy";
import { mapPool } from "@/lib/icp/map-pool";

/** How many channels one model call can read. The catalog is walked in batches of this size. */
const MODEL_READ_BATCH = 40;
/** Model calls in flight at once. The batches stay the same size. */
const MODEL_CALLS_AT_ONCE = 4;

export type IcpSelectCandidate = {
  id: string;
  channelName: string;
  description: string | null;
  keywords: string[];
  channelIcp: unknown;
  recentPublicVideos: unknown;
};

type DomainDecision = {
  id?: unknown;
  path?: unknown;
  label?: unknown;
  evidence?: unknown;
  audienceFit?: unknown;
  confidence?: unknown;
};

export type ParsedDomainSelection = {
  decisions: ChannelDomainDecision[];
};

export function parseDomainSelection(
  raw: string,
  allowed: Set<string>,
  limit: number,
): ParsedDomainSelection {
  const empty = { decisions: [] };
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return empty;
  }
  if (!parsed || typeof parsed !== "object") return empty;
  const root = parsed as { decisions?: unknown };
  if (!Array.isArray(root.decisions)) return empty;
  const decisions: ChannelDomainDecision[] = [];
  for (const rawDecision of root.decisions) {
    if (!rawDecision || typeof rawDecision !== "object") continue;
    const decision = rawDecision as DomainDecision;
    const id = typeof decision.id === "string" ? decision.id : "";
    const label = typeof decision.label === "string" ? decision.label.trim() : "";
    const evidence = Array.isArray(decision.evidence)
      ? decision.evidence
        .filter((value): value is string => typeof value === "string" && Boolean(value.trim()))
        .map((value) => value.replace(/\s+/g, " ").trim().slice(0, 300))
        .slice(0, 5)
      : [];
    const confidence = typeof decision.confidence === "number" ? decision.confidence : NaN;
    if (!id || !allowed.has(id) || decisions.some((item) => item.creatorId === id)) continue;
    if (!isDomainPath(decision.path) || !label || evidence.length === 0) continue;
    if (decision.audienceFit !== "strong" && decision.audienceFit !== "weak" && decision.audienceFit !== "unclear") continue;
    if (!Number.isFinite(confidence) || confidence < MIN_DOMAIN_CONFIDENCE || confidence > 1) continue;
    decisions.push({
      creatorId: id,
      path: decision.path,
      label: label.slice(0, 120),
      evidence,
      audienceFit: decision.audienceFit,
      confidence,
    });
    if (decisions.length >= limit) break;
  }
  return { decisions };
}

export type DomainSelectionResult = {
  creatorIds: string[];
  audits: DomainMatchAudit[];
};

type SelectInput = {
  brandName: string;
  snapshot: unknown;
  searchQueries: string[];
  advertiserDomain: DomainProfile;
  candidates: IcpSelectCandidate[];
  limit: number;
};

/** The channel's own domain. Recent videos are not part of this decision. */
export function domainClassificationInstructions(role: "classifier" | "verifier", advertiserDomain: DomainProfile) {
  return [
    role === "classifier"
      ? "Classify each YouTube channel's own content domain."
      : "Independently verify each YouTube channel's own content domain. You have not seen another classifier's decision.",
    `The advertiser domain is fixed as ${advertiserDomain.path} (${advertiserDomain.label}).`,
    "Decide from the channel name, the About description, the keywords, and the audience profile.",
    "Recent videos are not evidence. Do not reject a channel because its latest videos do not mention the advertiser's product, offer, or campaign subject.",
    "A channel in the advertiser domain is a fit even when a recent video covers a narrower topic.",
    "Choose exactly one path from the canonical taxonomy.",
    "audienceFit is strong when the channel itself is in the advertiser domain, weak when it is another domain, and unclear when the channel profile is too thin to name a domain.",
    "Do not mark a channel unclear only because no recent video mentions the subject.",
    "Confidence is not a guess: use 0.85 or higher only when the channel profile is specific and unambiguous.",
    "Return a decision for every candidate.",
    "Return concise evidence, not hidden chain-of-thought.",
    'Return JSON only: {"decisions":[{"id":"","path":"","label":"","evidence":[""],"audienceFit":"strong|weak|unclear","confidence":0.0}]}.',
    `Taxonomy version ${DOMAIN_TAXONOMY_VERSION}:`,
    domainTaxonomyPrompt(),
  ].join("\n");
}

function candidatePayload(candidate: IcpSelectCandidate) {
  return {
    id: candidate.id,
    name: candidate.channelName,
    description: candidate.description?.slice(0, 500) || null,
    keywords: candidate.keywords.slice(0, 12),
    audience: readChannelIcp(candidate.channelIcp),
  };
}

async function classify(
  input: SelectInput,
  candidates: IcpSelectCandidate[],
  role: "classifier" | "verifier",
) {
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) return { model: "", decisions: [] as ChannelDomainDecision[] };
  const model = process.env.DEEPSEEK_MODEL?.trim() || "deepseek-chat";
  const response = await fetch(process.env.DEEPSEEK_API_URL?.trim() || "https://api.deepseek.com/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      temperature: 0,
      max_tokens: 8000,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: domainClassificationInstructions(role, input.advertiserDomain),
        },
        {
          role: "user",
          content: JSON.stringify({
            advertiserDomain: input.advertiserDomain,
            channels: candidates.map(candidatePayload),
          }),
        },
      ],
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    logger.warn("icp domain pass skipped", { role, status: response.status });
    return { model, decisions: [] as ChannelDomainDecision[] };
  }
  const body = (await response.json().catch(() => ({}))) as { choices?: { message?: { content?: string } }[] };
  const allowed = new Set(candidates.map((creator) => creator.id));
  const parsed = parseDomainSelection(body.choices?.[0]?.message?.content ?? "", allowed, candidates.length);
  return { model, decisions: parsed.decisions };
}

function isStrongFit(advertiserPath: string, decision: ChannelDomainDecision) {
  const relationship = domainRelationship(advertiserPath, decision.path);
  return (
    (relationship === "same_domain" || relationship === "direct_subdomain")
    && decision.audienceFit === "strong"
    && decision.confidence >= MIN_DOMAIN_CONFIDENCE
  );
}

/** Both passes must name the same strong path. Disagreement rejects the channel. */
export function agreeDomainAudits(input: {
  advertiserPath: string;
  classifier: ChannelDomainDecision[];
  verifier: ChannelDomainDecision[];
  model: string;
  limit: number;
}): DomainMatchAudit[] {
  const verified = new Map(input.verifier.map((decision) => [decision.creatorId, decision]));
  const audits: DomainMatchAudit[] = [];
  for (const classifier of input.classifier) {
    if (!isStrongFit(input.advertiserPath, classifier)) continue;
    const verifier = verified.get(classifier.creatorId);
    if (!verifier || !isStrongFit(input.advertiserPath, verifier) || classifier.path !== verifier.path) continue;
    const relationship = domainRelationship(input.advertiserPath, classifier.path);
    if (relationship !== "same_domain" && relationship !== "direct_subdomain") continue;
    audits.push({
      taxonomyVersion: DOMAIN_TAXONOMY_VERSION,
      advertiserPath: input.advertiserPath,
      classifier,
      verifier,
      relationship,
      confidence: Math.min(classifier.confidence, verifier.confidence),
      evidence: [...new Set([...classifier.evidence, ...verifier.evidence])].slice(0, 5),
      model: input.model,
      verifiedAt: new Date().toISOString(),
    });
    if (audits.length >= input.limit) break;
  }
  return audits;
}

function batchesOf<T>(items: T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let index = 0; index < items.length; index += size) batches.push(items.slice(index, index + size));
  return batches;
}

async function classifyAll(
  input: SelectInput,
  candidates: IcpSelectCandidate[],
  role: "classifier" | "verifier",
) {
  const results = await mapPool(
    batchesOf(candidates, MODEL_READ_BATCH),
    MODEL_CALLS_AT_ONCE,
    (batch) => classify(input, batch, role),
  );
  return {
    model: results.find((result) => result.model)?.model ?? "",
    decisions: results.flatMap((result) => result.decisions),
  };
}

function isAdjacentCandidate(advertiserPath: string, decision: ChannelDomainDecision) {
  return domainRelationship(advertiserPath, decision.path) === "adjacent"
    && decision.confidence >= MIN_DOMAIN_CONFIDENCE;
}

/** A clear domain agreement is kept. A neighbor disagreement is kept only when recent videos cover the subject. */
export async function selectCreatorsForIcp(input: SelectInput): Promise<DomainSelectionResult> {
  if (input.limit <= 0 || input.candidates.length === 0) return { creatorIds: [], audits: [] };
  const first = await classifyAll(input, input.candidates, "classifier");
  const preliminary = first.decisions.filter((decision) =>
    isStrongFit(input.advertiserDomain.path, decision) || isAdjacentCandidate(input.advertiserDomain.path, decision)
  );
  if (preliminary.length === 0) return { creatorIds: [], audits: [] };
  const preliminaryIds = new Set(preliminary.map((decision) => decision.creatorId));
  const verifyCandidates = input.candidates.filter((candidate) => preliminaryIds.has(candidate.id));
  const second = await classifyAll(input, verifyCandidates, "verifier");
  const agreed = agreeDomainAudits({
    advertiserPath: input.advertiserDomain.path,
    classifier: preliminary.filter((decision) => isStrongFit(input.advertiserDomain.path, decision)),
    verifier: second.decisions,
    model: first.model || second.model,
    limit: input.limit,
  });
  const accepted = new Set(agreed.map((audit) => audit.classifier.creatorId));
  const verified = new Map(second.decisions.map((decision) => [decision.creatorId, decision]));
  const byId = new Map(input.candidates.map((candidate) => [candidate.id, candidate]));
  const neighbors = preliminary.flatMap((decision) => {
    if (accepted.has(decision.creatorId)) return [];
    const other = verified.get(decision.creatorId);
    const candidate = byId.get(decision.creatorId);
    if (!other || !candidate) return [];
    const pair = neighborDomainPair(input.advertiserDomain.path, decision, other);
    if (!pair) return [];
    return [{
      id: decision.creatorId,
      aligned: pair.aligned,
      neighbor: pair.neighbor,
      videos: readRecentPublicVideos(candidate.recentPublicVideos),
    }];
  });
  const rescued = neighbors.length > 0 && agreed.length < input.limit
    ? await confirmNeighborVideos({
      advertiserDomain: input.advertiserDomain,
      snapshot: input.snapshot,
      channels: neighbors,
    })
    : [];
  const audits = [...agreed, ...rescued].slice(0, input.limit);
  logger.info("icp domain selection", {
    advertiserDomain: input.advertiserDomain.path,
    candidates: input.candidates.length,
    classified: preliminary.length,
    verified: agreed.length,
    rescued: rescued.length,
  });
  return { creatorIds: audits.map((audit) => audit.classifier.creatorId), audits };
}
