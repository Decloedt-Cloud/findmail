export type VerificationOutcome = "valid" | "invalid" | "unknown" | "review";

export function mapZeroBounceStatus(status: string): VerificationOutcome {
  const value = status.toLowerCase();
  if (value === "valid") return "valid";
  if (value === "invalid") return "invalid";
  if (value === "spamtrap" || value === "abuse" || value === "do_not_mail") return "review";
  return "unknown";
}

export function mapNeverBounceResult(result: string): VerificationOutcome {
  const value = result.toLowerCase();
  if (value === "valid") return "valid";
  if (value === "invalid") return "invalid";
  if (value === "disposable") return "review";
  return "unknown";
}

/** Instantly: verified + catch-all is not proof the mailbox exists. */
export function mapInstantlyVerification(
  verificationStatus: string,
  catchAll?: boolean | string | null,
): VerificationOutcome {
  const status = verificationStatus.toLowerCase();
  if (status === "invalid") return "invalid";
  if (status === "pending") return "unknown";
  if (status !== "verified") return "unknown";
  const catchAllFlag = catchAll === true || catchAll === "true";
  if (catchAllFlag) return "unknown";
  return "valid";
}

type InstantlyVerificationBody = {
  verification_status?: string;
  catch_all?: boolean | string | null;
};

export type VerificationProvider = {
  id: string;
  configured: boolean;
  verify: (email: string) => Promise<{ outcome: VerificationOutcome; rawStatus: string }>;
};

export function verificationProviderFromEnv(
  env: { provider?: string; apiKey?: string },
  fetchImpl: typeof fetch = fetch,
  options: { sleep?: (ms: number) => Promise<void>; maxPolls?: number } = {},
): VerificationProvider {
  const provider = (env.provider || "none").toLowerCase();
  const apiKey = env.apiKey?.trim() ?? "";
  if (provider === "none" || provider === "") {
    return { id: "none", configured: false, verify: async () => { throw new Error("Email verification provider is not configured"); } };
  }
  if (!apiKey) {
    return { id: provider, configured: false, verify: async () => { throw new Error(`${provider} API key is not configured`); } };
  }
  if (provider === "zerobounce") {
    return {
      id: "zerobounce",
      configured: true,
      async verify(email: string) {
        const url = new URL("https://api.zerobounce.net/v2/validate");
        url.searchParams.set("api_key", apiKey);
        url.searchParams.set("email", email);
        const response = await fetchImpl(url.toString());
        if (!response.ok) throw new Error(`ZeroBounce returned HTTP ${response.status}`);
        const body = (await response.json()) as { status?: string };
        const rawStatus = body.status ?? "unknown";
        return { outcome: mapZeroBounceStatus(rawStatus), rawStatus };
      },
    };
  }
  if (provider === "neverbounce") {
    return {
      id: "neverbounce",
      configured: true,
      async verify(email: string) {
        const response = await fetchImpl("https://api.neverbounce.com/v4/single/check", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ key: apiKey, email }),
        });
        if (!response.ok) throw new Error(`NeverBounce returned HTTP ${response.status}`);
        const body = (await response.json()) as { result?: string };
        const rawStatus = body.result ?? "unknown";
        return { outcome: mapNeverBounceResult(rawStatus), rawStatus };
      },
    };
  }
  if (provider === "instantly") {
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const maxPolls = Math.max(0, options.maxPolls ?? 6);
    return {
      id: "instantly",
      configured: true,
      async verify(email: string) {
        const headers = {
          Authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          Accept: "application/json",
        };
        const create = await fetchImpl("https://api.instantly.ai/api/v2/email-verification", {
          method: "POST",
          headers,
          body: JSON.stringify({ email }),
        });
        if (!create.ok) throw new Error(`Instantly returned HTTP ${create.status}`);
        let body = (await create.json()) as InstantlyVerificationBody;
        let polls = 0;
        while ((body.verification_status ?? "").toLowerCase() === "pending" && polls < maxPolls) {
          await sleep(2000);
          const check = await fetchImpl(
            `https://api.instantly.ai/api/v2/email-verification/${encodeURIComponent(email)}`,
            { headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" } },
          );
          if (!check.ok) throw new Error(`Instantly poll returned HTTP ${check.status}`);
          body = (await check.json()) as InstantlyVerificationBody;
          polls += 1;
        }
        const rawStatus = body.verification_status ?? "unknown";
        const catchLabel = body.catch_all == null ? "" : `,catch_all=${String(body.catch_all)}`;
        return {
          outcome: mapInstantlyVerification(rawStatus, body.catch_all),
          rawStatus: `${rawStatus}${catchLabel}`,
        };
      },
    };
  }
  return { id: provider, configured: false, verify: async () => { throw new Error(`Unsupported verification provider: ${provider}`); } };
}

export type HunterEmail = { email: string; sourceUrl: string | null };

export function hunterEmailsFromResponse(body: unknown): HunterEmail[] {
  const record = body && typeof body === "object" ? (body as { data?: { emails?: unknown[] } }) : {};
  const emails = Array.isArray(record.data?.emails) ? record.data.emails : [];
  return emails.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const email = "value" in item && typeof item.value === "string" ? item.value : "";
    if (!email) return [];
    const sources = "sources" in item && Array.isArray(item.sources) ? item.sources : [];
    const first = sources.find((source) => source && typeof source === "object" && "uri" in source) as { uri?: string } | undefined;
    return [{ email, sourceUrl: first?.uri ?? null }];
  });
}

export function hunterProviderFromEnv(env: { provider?: string; apiKey?: string }, fetchImpl: typeof fetch = fetch) {
  const provider = (env.provider || "none").toLowerCase();
  const apiKey = env.apiKey?.trim() ?? "";
  const configured = provider === "hunter" && apiKey.length > 0;
  return {
    id: configured ? "hunter" : provider || "none",
    configured,
    async findByDomain(domain: string) {
      if (!configured) return [] as HunterEmail[];
      const url = new URL("https://api.hunter.io/v2/domain-search");
      url.searchParams.set("domain", domain);
      url.searchParams.set("api_key", apiKey);
      url.searchParams.set("limit", "10");
      const response = await fetchImpl(url.toString());
      if (!response.ok) throw new Error(`Hunter returned HTTP ${response.status}`);
      return hunterEmailsFromResponse(await response.json());
    },
  };
}
