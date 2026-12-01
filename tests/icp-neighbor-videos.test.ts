import { describe, expect, it } from "vitest";
import {
  campaignSubjectText,
  neighborDomainPair,
  neighborVideoInstructions,
  parseNeighborVideoReview,
} from "@/lib/icp/neighbor-videos";
import type { ChannelDomainDecision, DomainProfile } from "@/lib/icp/domain-types";

const domain: DomainProfile = {
  taxonomyVersion: 1,
  path: "business/marketing/general",
  label: "Marketing",
  evidence: ["Brands buy creator campaigns."],
  confidence: 0.9,
  model: "deepseek-chat",
  classifiedAt: "2026-12-01T00:00:00.000Z",
};

function decision(path: string, audienceFit: ChannelDomainDecision["audienceFit"] = "strong"): ChannelDomainDecision {
  return {
    creatorId: "channel",
    path,
    label: path,
    evidence: ["The channel profile names this domain."],
    audienceFit,
    confidence: 0.9,
  };
}

describe("neighborDomainPair", () => {
  it("keeps a marketing pass beside an ecommerce pass", () => {
    const pair = neighborDomainPair(
      "business/marketing/general",
      decision("business/marketing/general"),
      { ...decision("business/ecommerce/general"), audienceFit: "weak" },
    );
    expect(pair?.aligned.path).toBe("business/marketing/general");
    expect(pair?.neighbor.path).toBe("business/ecommerce/general");
  });

  it("rejects a distant domain", () => {
    expect(neighborDomainPair(
      "business/marketing/general",
      decision("business/marketing/general"),
      decision("gaming/video-games/general"),
    )).toBeNull();
  });

  it("rejects two passes that already agree", () => {
    expect(neighborDomainPair(
      "business/marketing/general",
      decision("business/marketing/general"),
      decision("business/marketing/general"),
    )).toBeNull();
  });
});

describe("parseNeighborVideoReview", () => {
  const known = new Map([["channel", new Set(["meta", "suppliers", "hook"])]]);

  it("keeps only video ids that belong to the channel", () => {
    const matched = parseNeighborVideoReview(
      JSON.stringify({ decisions: [{ id: "channel", videoIds: ["meta", "hook", "missing", "meta"] }] }),
      known,
    );
    expect(matched.get("channel")).toEqual(["meta", "hook"]);
  });

  it("drops a channel the review did not mention", () => {
    const matched = parseNeighborVideoReview(JSON.stringify({ decisions: [] }), known);
    expect(matched.has("channel")).toBe(false);
  });
});

describe("campaign subject", () => {
  it("includes the brief the videos are judged against", () => {
    const text = campaignSubjectText(
      { matchingText: "Reduce acquisition cost on Meta Ads", request: { title: "Acquisition" } },
      domain,
    );
    expect(text).toContain("Meta Ads");
    expect(text).toContain("Marketing");
    expect(neighborVideoInstructions(domain)).toContain("One matching video is not enough.");
  });
});
