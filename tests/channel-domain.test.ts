import { describe, expect, it } from "vitest";
import {
  auditFromStoredDomain,
  CHANNEL_DOMAIN_FILTER_MIN,
  decisionFromStoredDomain,
  domainConfidenceTrusted,
  readChannelDomain,
} from "@/lib/icp/channel-domain";
import { domainProfileFromReply, readDomainMatchAudit } from "@/lib/icp/domain-types";

const sportsDomain = {
  taxonomyVersion: 1,
  path: "sports/general/general",
  label: "Sports",
  evidence: ["The channel covers football and running."],
  confidence: 0.92,
  model: "deepseek-chat",
  classifiedAt: "2026-12-01T00:00:00.000Z",
};

describe("readChannelDomain", () => {
  it("reads every stored domain including a low confidence one", () => {
    expect(readChannelDomain(sportsDomain)?.path).toBe("sports/general/general");
    expect(readChannelDomain({ ...sportsDomain, confidence: 0.4 })?.confidence).toBe(0.4);
    expect(readChannelDomain({ ...sportsDomain, confidence: 0 })?.confidence).toBe(0);
  });
});

describe("domainConfidenceTrusted", () => {
  it("trusts filter and match thresholds separately", () => {
    expect(domainConfidenceTrusted({ ...sportsDomain, confidence: 0.72 }, CHANNEL_DOMAIN_FILTER_MIN)).toBe(true);
    expect(domainConfidenceTrusted({ ...sportsDomain, confidence: 0.4 }, CHANNEL_DOMAIN_FILTER_MIN)).toBe(false);
    expect(domainConfidenceTrusted({ ...sportsDomain, confidence: 0.72 }, 0.85)).toBe(false);
  });
});

describe("domainProfileFromReply", () => {
  it("stores a low-confidence domain when asked", () => {
    const read = domainProfileFromReply(
      JSON.stringify({
        domain: {
          path: "sports/general/general",
          label: "Sports",
          evidence: ["Football training tips"],
          confidence: 0.35,
        },
      }),
      "deepseek-chat",
      { minConfidence: 0 },
    );
    expect(read.profile?.confidence).toBe(0.35);
  });
});

describe("auditFromStoredDomain", () => {
  it("keeps a compatible product and content pair without a live model call", () => {
    const audit = auditFromStoredDomain("fashion/footwear/general", "c1", sportsDomain);
    expect(audit?.relationship).toBe("compatible");
    expect(audit?.classifier.creatorId).toBe("c1");
    expect(decisionFromStoredDomain("c1", sportsDomain).audienceFit).toBe("strong");
    expect(readDomainMatchAudit(audit)?.classifier.path).toBe("sports/general/general");
  });

  it("drops an unrelated or weak stored domain", () => {
    expect(auditFromStoredDomain("beauty/makeup/general", "c1", sportsDomain)).toBeNull();
    expect(auditFromStoredDomain("fashion/footwear/general", "c1", { ...sportsDomain, confidence: 0.72 })).toBeNull();
  });
});
