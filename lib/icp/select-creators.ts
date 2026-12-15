import {
  auditFromStoredDomain,
  CHANNEL_DOMAIN_FILTER_MIN,
  decisionFromStoredDomain,
  domainConfidenceTrusted,
  readChannelDomain,
} from "@/lib/icp/channel-domain";
import { readChannelIcp } from "@/lib/icp/channel-icp";
import { confirmNeighborVideos, neighborDomainPair, type NeighborChannel } from "@/lib/icp/neighbor-videos";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { Prisma } from "@prisma/client";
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
  isMatchingDomain,
} from "@/lib/icp/domain-taxonomy";
import { mapPool } from "@/lib/icp/map-pool";

/** How many channels one model call can read. The catalog is walked in batches of this size. */
const MODEL_READ_BATCH = 40;
/** Model calls in flight at once. The batches stay the same size. */
const MODEL_CALLS_AT_ONCE = 4;
/**
 * Uncached channels one model wave may read for `limit` channels still to match.
 * Vector order is kept: a wave reads the nearest `limit × multiplier` without a
 * trusted stored domain, and a later wave continues behind them, so the batch
 * limit counts matched channels instead of the candidates read first.
 */
export const MODEL_CANDIDATE_MULTIPLIER = 2;

/** Candidates one model wave reads for `limit` channels still to match. */
export function modelCandidateCap(limit: number, multiplier = MODEL_CANDIDATE_MULTIPLIER): number {
  if (limit <= 0) return 0;
  return Math.max(limit, limit * multiplier);
}

/** A wave is at least one full model batch, so a shrinking target does not degrade into tiny calls. */
function candidateWaveSize(remaining: number) {
  return Math.max(modelCandidateCap(remaining), MODEL_READ_BATCH);
}

export type IcpSelectCandidate = {
  id: string;
  channelName: string;
  description: string | null;
  keywords: string[];
  channelIcp: unknown;
  channelDomain?: unknown;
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
  options?: { minConfidence?: number },
): ParsedDomainSelection {
  const minConfidence = options?.minConfidence ?? MIN_DOMAIN_CONFIDENCE;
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
    if (!Number.isFinite(confidence) || confidence < minConfidence || confidence > 1) continue;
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
  /**
   * Candidates actually sent to the model. Everything else never got a verdict:
   * `modelCandidateCap` keeps the nearest `limit × multiplier` of the queue, so a
   * run can reject a channel it never looked at. Reporting those as "off domain"
   * would blame the classifier for a cap.
   */
  classifiedIds: string[];
  /**
   * True when a model pass never answered, so the candidates it was given have
   * no verdict. They are "unknown", not "off domain": the run must keep them
   * instead of deleting the batch for a gate that could not run.
   */
  gateFailed: boolean;
};

type SelectInput = {
  brandName: string;
  snapshot: unknown;
  searchQueries: string[];
  advertiserDomain: DomainProfile;
  candidates: IcpSelectCandidate[];
  limit: number;
  /** Stop starting new candidate waves once this instant has passed. */
  deadlineAt?: number;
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

type DomainDecisionBatch = {
  model: string;
  decisions: ChannelDomainDecision[];
  storeDecisions: ChannelDomainDecision[];
  /** True when the model never answered, so "no decision" is not "no match". */
  failed: boolean;
};

function noDecisions(model = ""): DomainDecisionBatch {
  return { model, decisions: [], storeDecisions: [], failed: true };
}

async function classify(
  input: SelectInput,
  candidates: IcpSelectCandidate[],
  role: "classifier" | "verifier",
): Promise<DomainDecisionBatch> {
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) return noDecisions();
  const model = process.env.DEEPSEEK_MODEL?.trim() || "deepseek-chat";
  /* The abort below is the only clock this call has. Without this guard a model
     that times out threw out of the whole match run: the search and the channel
     reads were already paid for, the links are written after this gate, and the
     run was marked FAILED with nothing attached to the request. */
  let response: Response;
  try {
    response = await fetch(process.env.DEEPSEEK_API_URL?.trim() || "https://api.deepseek.com/chat/completions", {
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
  } catch (error) {
    logger.warn("icp domain pass failed", {
      role,
      candidates: candidates.length,
      message: error instanceof Error ? error.message : "unknown",
    });
    return noDecisions(model);
  }
  if (!response.ok) {
    logger.warn("icp domain pass skipped", { role, status: response.status });
    return noDecisions(model);
  }
  const body = (await response.json().catch(() => ({}))) as { choices?: { message?: { content?: string } }[] };
  const content = body.choices?.[0]?.message?.content ?? "";
  const allowed = new Set(candidates.map((creator) => creator.id));
  const parsed = parseDomainSelection(content, allowed, candidates.length);
  const storeDecisions = parseDomainSelection(content, allowed, candidates.length, { minConfidence: 0 });
  return { model, decisions: parsed.decisions, storeDecisions: storeDecisions.decisions, failed: false };
}

function isStrongFit(advertiserPath: string, decision: ChannelDomainDecision) {
  return (
    isMatchingDomain(advertiserPath, decision.path)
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
    if (relationship !== "same_domain" && relationship !== "direct_subdomain" && relationship !== "compatible") continue;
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

async function classifyUntil(
  input: SelectInput,
  candidates: IcpSelectCandidate[],
  role: "classifier" | "verifier",
  enough: (decisions: ChannelDomainDecision[]) => boolean,
) {
  const batches = batchesOf(candidates, MODEL_READ_BATCH);
  const decisions: ChannelDomainDecision[] = [];
  const storeDecisions: ChannelDomainDecision[] = [];
  let model = "";
  let failed = false;
  for (let index = 0; index < batches.length; index += MODEL_CALLS_AT_ONCE) {
    const wave = batches.slice(index, index + MODEL_CALLS_AT_ONCE);
    const results = await mapPool(wave, MODEL_CALLS_AT_ONCE, (batch) => classify(input, batch, role));
    for (const result of results) {
      if (result.model) model = result.model;
      if (result.failed) failed = true;
      decisions.push(...result.decisions);
      storeDecisions.push(...result.storeDecisions);
    }
    if (enough(decisions)) break;
  }
  return { model, decisions, storeDecisions, failed };
}

function isAdjacentCandidate(advertiserPath: string, decision: ChannelDomainDecision) {
  return domainRelationship(advertiserPath, decision.path) === "adjacent"
    && decision.confidence >= MIN_DOMAIN_CONFIDENCE;
}

/** A clear domain agreement is kept. A neighbor disagreement is kept only when recent videos cover the subject. */
export async function selectCreatorsForIcp(input: SelectInput): Promise<DomainSelectionResult> {
  if (input.limit <= 0 || input.candidates.length === 0) {
    return { creatorIds: [], audits: [], classifiedIds: [], gateFailed: false };
  }

  const storedMatched: DomainMatchAudit[] = [];
  const storedAdjacent: Array<{
    id: string;
    aligned: ChannelDomainDecision;
    neighbor: ChannelDomainDecision;
    videos: ReturnType<typeof readRecentPublicVideos>;
  }> = [];
  const needsModel: IcpSelectCandidate[] = [];
  let storedSkipped = 0;
  let gateFailed = false;

  for (const candidate of input.candidates) {
    const stored = readChannelDomain(candidate.channelDomain);
    if (!stored) {
      needsModel.push(candidate);
      continue;
    }
    const relationship = domainRelationship(input.advertiserDomain.path, stored.path);
    if (isMatchingDomain(input.advertiserDomain.path, stored.path)) {
      // Auto-keep only at match confidence. A weaker stored path is re-checked live.
      if (domainConfidenceTrusted(stored, MIN_DOMAIN_CONFIDENCE)) {
        const audit = auditFromStoredDomain(input.advertiserDomain.path, candidate.id, stored);
        if (audit) storedMatched.push(audit);
        continue;
      }
      needsModel.push(candidate);
      continue;
    }
    if (relationship === "adjacent") {
      if (domainConfidenceTrusted(stored, MIN_DOMAIN_CONFIDENCE)) {
        const neighbor = decisionFromStoredDomain(candidate.id, stored);
        storedAdjacent.push({
          id: candidate.id,
          aligned: {
            creatorId: candidate.id,
            path: input.advertiserDomain.path,
            label: input.advertiserDomain.label,
            evidence: input.advertiserDomain.evidence.slice(0, 5),
            audienceFit: "strong",
            confidence: Math.max(input.advertiserDomain.confidence, MIN_DOMAIN_CONFIDENCE),
          },
          neighbor: { ...neighbor, audienceFit: "weak" },
          videos: readRecentPublicVideos(candidate.recentPublicVideos),
        });
        continue;
      }
      needsModel.push(candidate);
      continue;
    }
    // Unrelated: trust the skip only from the filter threshold upward.
    if (domainConfidenceTrusted(stored, CHANNEL_DOMAIN_FILTER_MIN)) {
      storedSkipped += 1;
      continue;
    }
    needsModel.push(candidate);
  }

  const roomAfterStored = Math.max(0, input.limit - storedMatched.length);
  let agreed: DomainMatchAudit[] = [];
  const neighborPool: NeighborChannel[] = [];
  const classifiedIdList: string[] = [];
  let preliminaryCount = 0;
  let classifierMs = 0;
  let verifierMs = 0;
  let model = "";
  const byId = new Map(needsModel.map((candidate) => [candidate.id, candidate]));

  for (let cursor = 0; cursor < needsModel.length && agreed.length < roomAfterStored; ) {
    if (input.deadlineAt != null && Date.now() >= input.deadlineAt) {
      logger.info("icp domain selection budget spent", {
        advertiserDomain: input.advertiserDomain.path,
        accepted: storedMatched.length + agreed.length,
        limit: input.limit,
        queued: needsModel.length,
        read: cursor,
      });
      break;
    }
    const remaining = roomAfterStored - agreed.length;
    const wave = needsModel.slice(cursor, cursor + candidateWaveSize(remaining));
    cursor += wave.length;
    classifiedIdList.push(...wave.map((candidate) => candidate.id));
    const gateStartedAt = Date.now();
    const first = await classifyUntil(
      input,
      wave,
      "classifier",
      (decisions) =>
        decisions.filter((decision) => isStrongFit(input.advertiserDomain.path, decision)).length >= remaining,
    );
    if (first.failed) gateFailed = true;
    classifierMs += Date.now() - gateStartedAt;
    if (first.model) model = first.model;
    await rememberChannelDomains(first.storeDecisions, first.model);
    const preliminary = first.decisions.filter((decision) =>
      isStrongFit(input.advertiserDomain.path, decision) || isAdjacentCandidate(input.advertiserDomain.path, decision)
    );
    preliminaryCount += preliminary.length;
    if (preliminary.length > 0) {
      const preliminaryIds = new Set(preliminary.map((decision) => decision.creatorId));
      const verifyCandidates = wave.filter((candidate) => preliminaryIds.has(candidate.id));
      const verifierStartedAt = Date.now();
      const second = await classifyUntil(
        input,
        verifyCandidates,
        "verifier",
        (decisions) =>
          agreeDomainAudits({
            advertiserPath: input.advertiserDomain.path,
            classifier: preliminary.filter((decision) => isStrongFit(input.advertiserDomain.path, decision)),
            verifier: decisions,
            model: model || first.model,
            limit: remaining,
          }).length >= remaining,
      );
      if (second.failed) gateFailed = true;
      verifierMs += Date.now() - verifierStartedAt;
      const acceptedWave = agreeDomainAudits({
        advertiserPath: input.advertiserDomain.path,
        classifier: preliminary.filter((decision) => isStrongFit(input.advertiserDomain.path, decision)),
        verifier: second.decisions,
        model: model || first.model,
        limit: remaining,
      });
      agreed = [...agreed, ...acceptedWave];
      const accepted = new Set(agreed.map((audit) => audit.classifier.creatorId));
      const verified = new Map(second.decisions.map((decision) => [decision.creatorId, decision]));
      for (const decision of preliminary) {
        if (accepted.has(decision.creatorId)) continue;
        const other = verified.get(decision.creatorId);
        const candidate = byId.get(decision.creatorId);
        if (!other || !candidate) continue;
        const pair = neighborDomainPair(input.advertiserDomain.path, decision, other);
        if (!pair) continue;
        neighborPool.push({
          id: decision.creatorId,
          aligned: pair.aligned,
          neighbor: pair.neighbor,
          videos: readRecentPublicVideos(candidate.recentPublicVideos),
        });
      }
      if (second.failed) break;
    }
    if (first.failed) break;
  }

  let modelRescued: DomainMatchAudit[] = [];
  const roomForNeighbors = Math.max(0, roomAfterStored - agreed.length);
  const neighborDeadlineHit = input.deadlineAt != null && Date.now() >= input.deadlineAt;
  if (neighborPool.length > 0 && roomForNeighbors > 0 && !neighborDeadlineHit) {
    modelRescued = (await confirmNeighborVideos({
      advertiserDomain: input.advertiserDomain,
      snapshot: input.snapshot,
      channels: neighborPool.slice(0, Math.max(roomForNeighbors, MODEL_READ_BATCH)),
    })).slice(0, roomForNeighbors);
  }

  const acceptedIds = new Set([
    ...storedMatched.map((audit) => audit.classifier.creatorId),
    ...agreed.map((audit) => audit.classifier.creatorId),
    ...modelRescued.map((audit) => audit.classifier.creatorId),
  ]);
  const roomForStoredAdjacent = Math.max(0, input.limit - acceptedIds.size);
  const storedRescued = storedAdjacent.length > 0 && roomForStoredAdjacent > 0
    ? (await confirmNeighborVideos({
      advertiserDomain: input.advertiserDomain,
      snapshot: input.snapshot,
      channels: storedAdjacent.filter((row) => !acceptedIds.has(row.id)),
    })).slice(0, roomForStoredAdjacent)
    : [];

  const audits = [...storedMatched, ...agreed, ...modelRescued, ...storedRescued].slice(0, input.limit);
  logger.info("icp domain selection", {
    advertiserDomain: input.advertiserDomain.path,
    candidates: input.candidates.length,
    storedMatched: storedMatched.length,
    storedAdjacent: storedAdjacent.length,
    storedSkipped,
    modelCandidates: needsModel.length,
    modelQueued: classifiedIdList.length,
    classified: preliminaryCount,
    verified: agreed.length,
    rescued: modelRescued.length + storedRescued.length,
    gateFailed,
    classifierMs,
    verifierMs,
  });
  return {
    creatorIds: audits.map((audit) => audit.classifier.creatorId),
    audits,
    classifiedIds: classifiedIdList,
    gateFailed,
  };
}

/** A live classification is written so the next search does not pay for it again. */
async function rememberChannelDomains(decisions: ChannelDomainDecision[], model: string) {
  const at = new Date().toISOString();
  await Promise.all(decisions.map(async (decision) => {
    try {
      await prisma.creator.update({
        where: { id: decision.creatorId },
        data: {
          channelDomain: {
            taxonomyVersion: DOMAIN_TAXONOMY_VERSION,
            path: decision.path,
            label: decision.label,
            evidence: decision.evidence,
            confidence: decision.confidence,
            model: model || "deepseek-chat",
            classifiedAt: at,
          } as Prisma.InputJsonValue,
        },
      });
    } catch (error) {
      logger.warn("channel domain store skipped", {
        creatorId: decision.creatorId,
        message: error instanceof Error ? error.message.slice(0, 200) : "unknown",
      });
    }
  }));
}
