import { afterEach, describe, expect, it, vi } from "vitest";
import {
  diagnoseChannelIcp,
  parseChannelIcp,
  writeChannelIcp,
  writeChannelIcpDetailed,
} from "@/lib/icp/channel-icp";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("parseChannelIcp", () => {
  it("keeps the audience profile", () => {
    const profile = parseChannelIcp(`{
      "name": "Veterinary clinic owners",
      "description": "People who run a small animal clinic and look for practice software.",
      "interests": ["clinic software"],
      "problems": ["paper records"],
      "goals": ["faster billing"],
      "useCases": ["appointment reminders"],
      "productCategories": ["veterinary software"]
    }`);
    expect(profile?.name).toBe("Veterinary clinic owners");
    expect(profile?.problems).toEqual(["paper records"]);
  });

  it("drops a reply that has no audience name", () => {
    expect(parseChannelIcp('{"description":"Viewers"}')).toBeNull();
    expect(diagnoseChannelIcp('{"description":"Viewers"}').diagnostic).toMatchObject({
      reason: "missing-or-invalid-name",
      fields: ["description"],
    });
  });

  it("reads a nested profile with alternate field names", () => {
    const profile = parseChannelIcp(
      '{"audience":{"audience_name":"Clinic teams","summary":"Veterinary professionals improving patient care.","use_cases":["case reviews"],"product_categories":["veterinary education"]}}',
    );
    expect(profile?.name).toBe("Clinic teams");
    expect(profile?.useCases).toEqual(["case reviews"]);
  });

  it("retries one unreadable DeepSeek response", async () => {
    const previousKey = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = "test-key";
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "" } }] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        choices: [{ message: { content: '{"name":"Veterinary teams","description":"People working in veterinary clinics.","interests":[],"problems":[],"goals":[],"useCases":[],"productCategories":[]}' } }],
      }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    try {
      const profile = await writeChannelIcp({
        id: "channel-1",
        title: "Vet channel",
        description: "Clinical education",
        keywords: ["veterinary"],
        country: "FR",
      });
      expect(profile.name).toBe("Veterinary teams");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = previousKey;
    }
  });

  it("reports the keyword fallback as not generated", async () => {
    /* Without a key the profile is built from the channel's own keywords — a
       placeholder for a live match, not an audience anybody described. A catalog
       writer must be able to tell the two apart. */
    const previousKey = process.env.DEEPSEEK_API_KEY;
    delete process.env.DEEPSEEK_API_KEY;
    try {
      const outcome = await writeChannelIcpDetailed({
        id: "channel-1",
        title: "Vet channel",
        description: "Clinical education",
        keywords: ["veterinary", "clinics"],
        country: "FR",
      });
      expect(outcome.generated).toBe(false);
      expect(outcome.profile.name).toBe("Vet channel viewers");
      expect(outcome.profile.interests).toEqual(["veterinary", "clinics"]);
    } finally {
      if (previousKey !== undefined) process.env.DEEPSEEK_API_KEY = previousKey;
    }
  });

  it("marks a real reply as generated", async () => {
    const previousKey = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = "test-key";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(JSON.stringify({
        choices: [{ message: { content: '{"name":"Veterinary teams","description":"People working in veterinary clinics.","interests":[],"problems":[],"goals":[],"useCases":[],"productCategories":[]}' } }],
      }), { status: 200 }),
    ));
    try {
      const outcome = await writeChannelIcpDetailed({
        id: "channel-1",
        title: "Vet channel",
        description: "Clinical education",
        keywords: ["veterinary"],
        country: "FR",
      });
      expect(outcome.generated).toBe(true);
      expect(outcome.profile.name).toBe("Veterinary teams");
    } finally {
      if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = previousKey;
    }
  });

  it("gives a cut-off reply a second, bigger budget", async () => {
    /* A profile that ran into `max_tokens` is a real reply being cut, not a bad
       one: the retry has to make room, or the same ceiling truncates it again. */
    const previousKey = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = "test-key";
    const bodies: Array<{ max_tokens: number }> = [];
    const cut = new Response(JSON.stringify({
      choices: [{
        message: { content: '{"name":"Développeurs francophones","description":"Développeurs qui veulent passer' },
        finish_reason: "length",
      }],
    }), { status: 200 });
    const whole = new Response(JSON.stringify({
      choices: [{
        message: { content: '{"name":"Développeurs francophones","description":"Développeurs en transition vers DevOps.","interests":[],"problems":[],"goals":[],"useCases":[],"productCategories":[]}' },
        finish_reason: "stop",
      }],
    }), { status: 200 });
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body) as { max_tokens: number });
      return bodies.length === 1 ? cut : whole;
    }));

    try {
      const outcome = await writeChannelIcpDetailed({
        id: "channel-1",
        title: "chillotech",
        description: "DevOps pour développeurs francophones",
        keywords: ["devops"],
        country: "FR",
      });
      expect(outcome.generated).toBe(true);
      expect(outcome.profile.name).toBe("Développeurs francophones");
      expect(bodies).toHaveLength(2);
      expect(bodies[1].max_tokens).toBeGreaterThan(bodies[0].max_tokens);
    } finally {
      if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = previousKey;
    }
  });

  it("names a cut-off reply truncated instead of unreadable JSON", async () => {
    /* The old log said "json-object-not-found" for a reply whose only defect was
       the ceiling, which sends the reader looking at the parser. */
    const previousKey = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = "test-key";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cut = () => new Response(JSON.stringify({
      choices: [{
        message: { content: '{"name":"Développeurs francophones","description":"Développeurs qui veulent passer' },
        finish_reason: "length",
      }],
    }), { status: 200 });
    vi.stubGlobal("fetch", vi.fn(async () => cut()));

    try {
      const outcome = await writeChannelIcpDetailed({
        id: "channel-1",
        title: "chillotech",
        description: "DevOps pour développeurs francophones",
        keywords: ["devops"],
        country: "FR",
      });
      expect(outcome.generated).toBe(false);
      const last = JSON.parse(String(warn.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
      expect(last).toMatchObject({ msg: "channel icp fallback", reason: "truncated", finish: "length" });
      /* The tail proves where the reply stopped. */
      expect(String(last.preview)).toContain("veulent passer");
    } finally {
      if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = previousKey;
    }
  });

  it("keeps the provider's 400 message in the server log", async () => {
    const previousKey = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = "test-key";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      error: { message: "Maximum context length exceeded" },
    }), { status: 400 })));

    try {
      const outcome = await writeChannelIcpDetailed({
        id: "channel-1",
        title: "chillotech",
        description: "DevOps pour développeurs francophones",
        keywords: ["devops"],
        country: "FR",
      });
      expect(outcome.generated).toBe(false);
      const last = JSON.parse(String(warn.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
      expect(last).toMatchObject({
        msg: "channel icp fallback",
        status: 400,
        reason: "http-400",
        providerError: "Maximum context length exceeded",
      });
    } finally {
      if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = previousKey;
    }
  });

  it("tells padding apart from an empty answer", async () => {
    const previousKey = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = "test-key";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    /* A model that spends its budget on whitespace returns 200 with nothing to
       read; the length is the only evidence it had the room and wasted it. */
    const padded = () => new Response(JSON.stringify({
      choices: [{ message: { content: " ".repeat(1200) }, finish_reason: "length" }],
    }), { status: 200 });
    vi.stubGlobal("fetch", vi.fn(async () => padded()));

    try {
      await writeChannelIcpDetailed({
        id: "channel-1",
        title: "chillotech",
        description: "DevOps pour développeurs francophones",
        keywords: ["devops"],
        country: "FR",
      });
      const last = JSON.parse(String(warn.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
      expect(last).toMatchObject({ reason: "truncated-whitespace", contentLength: 1200 });
    } finally {
      if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = previousKey;
    }
  });
});
