import { afterEach, describe, expect, it, vi } from "vitest";
import {
  auditFromStoredDomain,
  CHANNEL_DOMAIN_FILTER_MIN,
  decisionFromStoredDomain,
  domainConfidenceTrusted,
  readChannelDomain,
  writeChannelDomain,
} from "@/lib/icp/channel-domain";
import { domainProfileFromReply, readDomainMatchAudit } from "@/lib/icp/domain-types";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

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

describe("unreadable domain replies", () => {
  it("names the ways a reply can fail", () => {
    /* One reason for all three is what made a ceiling problem look like a parser
       bug for a whole production run. */
    expect(domainProfileFromReply("", "test").reason).toBe("the reply contained no JSON object");
    expect(domainProfileFromReply("[]", "test").reason).toBe("the reply contained no JSON object");
    expect(domainProfileFromReply('{"path":"sports/general/general","label":"Spo', "test").reason)
      .toBe("the reply was cut off before its closing brace");
    /* An inner object closed first, so `lastIndexOf("}")` slices at the wrong one. */
    expect(domainProfileFromReply('{"domain":{"path":"sports/general/general"', "test").reason)
      .toBe("the reply was cut off before its closing brace");
    expect(domainProfileFromReply('{"path":"sports/general/general", "label":}', "test").reason)
      .toBe("the reply was not valid JSON");
  });
});

describe("writeChannelDomain", () => {
  function stubReplies(replies: Array<{ content: string; finish: string }>) {
    const bodies: Array<{ max_tokens: number; messages: Array<{ role: string; content: string }> }> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: { body: string }) => {
      const index = Math.min(bodies.length, replies.length - 1);
      bodies.push(JSON.parse(init.body));
      const reply = replies[index];
      return new Response(JSON.stringify({
        choices: [{ message: { content: reply.content }, finish_reason: reply.finish }],
      }), { status: 200 });
    }));
    return bodies;
  }

  const channel = {
    id: "UC1",
    title: "chillotech",
    description: "DevOps pour développeurs francophones",
    keywords: ["devops"],
  };

  it("retries a cut-off reply with more room and a stricter instruction", async () => {
    const previousKey = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = "test-key";
    const bodies = stubReplies([
      { content: '{"path":"sports/general/gene', finish: "length" },
      {
        content: '{"path":"sports/general/general","label":"Sports","evidence":["Football training tips"],"confidence":0.9}',
        finish: "stop",
      },
    ]);
    try {
      const profile = await writeChannelDomain(channel);
      expect(profile?.path).toBe("sports/general/general");
      expect(bodies).toHaveLength(2);
      expect(bodies[1].max_tokens).toBeGreaterThan(bodies[0].max_tokens);
      /* A replay at temperature 0 was never going to differ; the system prompt does. */
      expect(bodies[1].messages[0].content).toContain("could not be parsed");
      expect(bodies[0].messages[0].content).not.toContain("could not be parsed");
    } finally {
      if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = previousKey;
    }
  });

  it("logs the end of the reply, the ceiling, and its length", async () => {
    const previousKey = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = "test-key";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cut = '{"path":"sports/general/general","label":"Spo';
    stubReplies([{ content: cut, finish: "length" }]);
    try {
      const profile = await writeChannelDomain(channel);
      expect(profile).toBeNull();
      const last = JSON.parse(String(warn.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
      expect(last).toMatchObject({
        msg: "channel domain skipped",
        finish: "length",
        truncated: true,
        reason: "the reply was cut off before its closing brace",
      });
      /* The tail is the only place a cut-off object is visible: its opening is valid. */
      expect(String(last.preview)).toContain("Spo");
    } finally {
      if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = previousKey;
    }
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
