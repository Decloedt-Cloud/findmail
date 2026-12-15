import { describe, expect, it } from "vitest";
import { modelCandidateCap, parseDomainSelection } from "@/lib/icp/select-creators";
import { liveGateCandidateTarget } from "@/lib/icp/match-clock";

const allowed = new Set(["fashion", "travel", "weak", "unsupported"]);

describe("modelCandidateCap", () => {
  it("reads about twice the batch target for live model calls", () => {
    expect(modelCandidateCap(0)).toBe(0);
    expect(modelCandidateCap(10)).toBe(20);
    expect(modelCandidateCap(50)).toBe(100);
  });
});

describe("liveGateCandidateTarget", () => {
  it("asks for a candidate pool above the matched target", () => {
    expect(liveGateCandidateTarget(0)).toBe(0);
    expect(liveGateCandidateTarget(20)).toBe(60);
  });

  it("never drops below the matched target when the clock is tight", () => {
    const now = 1_000_000;
    expect(liveGateCandidateTarget(20, now + 15_000, now)).toBe(20);
    expect(liveGateCandidateTarget(20, now + 120_000, now)).toBe(40);
    expect(liveGateCandidateTarget(20, now + 600_000, now)).toBe(60);
  });
});


function response(decisions: unknown[]) {
  return JSON.stringify({ decisions });
}

describe("parseDomainSelection", () => {
  it("keeps only strongly supported same-domain or direct-subdomain channels", () => {
    const parsed = parseDomainSelection(
      response([
        {
          id: "fashion",
          path: "fashion/apparel/streetwear",
          label: "Streetwear",
          evidence: ["Recent videos cover outfits and streetwear styling."],
          audienceFit: "strong",
          confidence: 0.94,
        },
        {
          id: "travel",
          path: "travel/destinations/general",
          label: "Travel",
          evidence: ["Recent videos publish destination guides."],
          audienceFit: "weak",
          confidence: 0.99,
        },
        {
          id: "weak",
          path: "fashion/apparel/general",
          label: "Fashion",
          evidence: ["One keyword says style."],
          audienceFit: "strong",
          confidence: 0.84,
        },
      ]),
      allowed,
      10,
    );

    expect(parsed.decisions.map((decision) => decision.creatorId)).toEqual(["fashion", "travel"]);
  });

  it("rejects a bare id list without domains, evidence, and confidence", () => {
    expect(
      parseDomainSelection(
        JSON.stringify({ creatorIds: ["fashion"] }),
        allowed,
        10,
      ),
    ).toEqual({ decisions: [] });
  });

  it("rejects a path outside the canonical taxonomy", () => {
    const parsed = parseDomainSelection(
      response([
        {
          id: "fashion",
          path: "made/up/domain",
          label: "Fashion",
          evidence: ["Fashion tutorials"],
          audienceFit: "strong",
          confidence: 0.99,
        },
      ]),
      allowed,
      10,
    );

    expect(parsed).toEqual({ decisions: [] });
  });

  it("rejects a high-confidence claim without channel evidence", () => {
    const parsed = parseDomainSelection(
      response([
        {
          id: "unsupported",
          path: "fashion/apparel/general",
          label: "Fashion",
          evidence: [],
          audienceFit: "strong",
          confidence: 0.99,
        },
      ]),
      allowed,
      10,
    );

    expect(parsed.decisions).toEqual([]);
  });
});
