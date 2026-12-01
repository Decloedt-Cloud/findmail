import { describe, expect, it } from "vitest";
import { auditFromStoredDomain, decisionFromStoredDomain, readChannelDomain } from "@/lib/icp/channel-domain";
import { readDomainMatchAudit } from "@/lib/icp/domain-types";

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
  it("reads a stored domain and rejects a thin one", () => {
    expect(readChannelDomain(sportsDomain)?.path).toBe("sports/general/general");
    expect(readChannelDomain({ ...sportsDomain, confidence: 0.4 })).toBeNull();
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

  it("drops an unrelated stored domain", () => {
    expect(auditFromStoredDomain("beauty/makeup/general", "c1", sportsDomain)).toBeNull();
  });
});
