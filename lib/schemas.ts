import { z } from "zod";
import { MAX_CREATOR_SUBSCRIBERS, MIN_CREATOR_SUBSCRIBERS } from "@/lib/constants";

const empty = (value: unknown) => (typeof value === "string" && value.trim() === "" ? undefined : value);

export const discoverySchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    keywords: z.array(z.string().trim().min(1).max(80)).min(1).max(12),
    /** Empty = every country (same idea as Wayo Ads “all countries”). */
    countries: z.array(z.string().trim().regex(/^[A-Za-z]{2}$/)).max(8).default([]),
    language: z.string().trim().min(2).max(12).optional(),
    minSubscribers: z.number().int().min(MIN_CREATOR_SUBSCRIBERS).max(MAX_CREATOR_SUBSCRIBERS).default(MIN_CREATOR_SUBSCRIBERS),
    maxSubscribers: z.number().int().min(MIN_CREATOR_SUBSCRIBERS).max(MAX_CREATOR_SUBSCRIBERS).optional(),
    maxResults: z.number().int().min(1).max(300),
    requirePublicEmail: z.boolean().optional().default(false),
    recencyDays: z.number().int().min(1).max(3650).optional(),
  })
  .refine((value) => value.minSubscribers == null || value.maxSubscribers == null || value.minSubscribers <= value.maxSubscribers, {
    message: "Minimum subscribers cannot exceed maximum subscribers",
    path: ["minSubscribers"],
  });

/**
 * DeepSeek writes longer ICP copy than a search needs. A field over the cap used
 * to fail the entire request with a 400, losing the search over a sentence — so
 * the text is clipped on arrival instead.
 */
const ICP_TEXT_MAX = 500;
const ICP_LIST_MAX = 12;

const icpText = z.string().trim().transform((value) => value.slice(0, ICP_TEXT_MAX));
const icpName = z
  .string()
  .trim()
  .min(1)
  .transform((value) => value.slice(0, ICP_TEXT_MAX));
const icpList = z
  .array(icpText)
  .transform((list) => list.slice(0, ICP_LIST_MAX));

const optionalWebsiteUrl = z.preprocess(
  (value) => (value == null || (typeof value === "string" && value.trim() === "") ? undefined : value),
  z.string().trim().url().max(300).optional(),
);

export const wayoAdsIcpSchema = z.object({
  onboardingId: z.string().trim().min(4).max(80),
  /* A campaign or brief can search from its text alone: a missing site is
     stored under a synthetic host, never a reason to refuse the search. */
  websiteUrl: optionalWebsiteUrl,
  brandName: z.string().trim().min(1).max(120),
  stage: z.enum(["simplified", "complex"]).optional().default("simplified"),
  requestId: z.string().trim().min(4).max(80).optional(),
  matchingText: z.string().trim().max(4000).optional(),
  maxChannels: z.number().int().min(1).max(50).optional(),
  /**
   * One more pass over the same request. The channels already proposed stay,
   * and the run looks for `maxChannels` new ones behind them.
   */
  searchAgain: z.boolean().optional().default(false),
  countries: z.array(z.string().trim().regex(/^[A-Za-z]{2}$/)).max(200).optional(),
  /** ISO 639-1 codes. Search phrases and YouTube relevanceLanguage use every one. */
  languages: z.array(z.string().trim().regex(/^[A-Za-z]{2}$/)).max(30).optional(),
  /** ISO 639-1. Kept when a caller still sends a single code. */
  language: z.string().trim().regex(/^[A-Za-z]{2}$/).optional(),
  request: z
    .object({
      title: icpText.optional(),
      description: z.string().trim().max(2000).optional(),
      niche: icpText.nullable().optional(),
      kind: icpText.nullable().optional(),
    })
    .optional(),
  icp: z.object({
    icps: z
      .array(
        z.object({
          icpRef: z.string().trim().min(1).max(80),
          name: icpName,
          description: icpText,
          interests: icpList,
          problems: icpList,
          goals: icpList,
          useCases: icpList,
          productCategories: icpList,
        }),
      )
      .min(1)
      .max(5),
    offers: z
      .array(
        z.object({
          offerRef: z.string().trim().min(1).max(80),
          name: icpName,
          description: icpText,
          valueProposition: icpText.nullable(),
        }),
      )
      .max(8)
      .optional()
      .default([]),
  }),
});

export const wayoAdsIcpMatchQuerySchema = z.object({
  onboardingId: z.string().trim().min(4).max(80),
  requestId: z.string().trim().min(4).max(80).optional(),
  countries: z.string().trim().max(1200).optional(),
  /** Current site. A previous site's finished search must not be returned for it. */
  website: z.string().trim().max(500).optional(),
});

/** Stop the search one request asked for. The request id is what scopes it. */
export const wayoAdsIcpCancelSchema = z.object({
  onboardingId: z.string().trim().min(4).max(80),
  requestId: z.string().trim().min(4).max(80),
});

export const wayoAdsCreatorQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  country: z.string().trim().regex(/^[A-Za-z]{2}$/).optional(),
  q: z.string().trim().min(1).max(200).optional(),
  /** Comma-separated creator ids or YouTube channel ids. Used to email a selection. */
  ids: z.string().trim().max(4000).optional(),
});

/** Invitation bounce from Wayo Ads: mailboxes Gmail says do not exist. */
export const wayoAdsEmailBouncesSchema = z.object({
  emails: z.array(z.string().trim().email().max(320)).min(1).max(100),
});

/** Wayo Ads creator→brand company lead prefilter. */
const codePrefix = z.string().trim().regex(/^\d{2,6}$/);

export const wayoAdsCompanyLeadSearchSchema = z.object({
  keywords: z.array(z.string().trim().min(1).max(80)).max(20).default([]),
  sicPrefixes: z.array(codePrefix).max(24).optional().default([]),
  naicsPrefixes: z.array(codePrefix).max(24).optional().default([]),
  /** Company size bands to keep: 0 MICRO, 1 MID, 2 MACRO, 3 MEGA. Empty = no filter. */
  bands: z.array(z.number().int().min(0).max(3)).max(4).optional().default([]),
  limit: z.number().int().min(1).max(200).optional().default(120),
  excludeIds: z.array(z.string().trim().min(1).max(80)).max(200).optional().default([]),
  /** Adds a COUNT(*) for the same window — used by the blurred teaser. */
  includeTotal: z.boolean().optional().default(false),
});

export const wayoAdsCompanyLeadSampleQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(48),
});

export const wayoAdsCompanyLeadByIdsSchema = z.object({
  ids: z.array(z.string().trim().min(1).max(80)).min(1).max(200),
});


export const creatorQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  country: z.string().trim().max(8).optional(),
  brandIcpId: z.string().trim().min(1).max(80).optional(),
  emailStatus: z
    .enum(["DISCOVERED", "SYNTAX_VALID", "VERIFIED", "INVALID", "UNKNOWN", "NOT_FOUND", "NEEDS_REVIEW"])
    .optional(),
  minSubscribers: z.coerce.number().int().nonnegative().optional(),
  maxSubscribers: z.coerce.number().int().nonnegative().optional(),
  hasEmail: z.enum(["true", "false"]).optional(),
  sort: z.enum(["relevance", "subscribers", "discoveredAt", "channelName", "averageViews", "lastActiveAt"]).default("relevance"),
  direction: z.enum(["asc", "desc"]).default("desc"),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  listId: z.string().optional(),
  ids: z.string().optional(),
  jobId: z.string().optional(),
});

export const bulkDiscoverSchema = z.object({
  creatorIds: z.array(z.string().min(1)).min(1).max(500),
});

export const verifySchema = z
  .object({
    emailIds: z.array(z.string().min(1)).min(1).max(500).optional(),
    /** Resolve the pending Instantly queue server-side (all, or first `limit`). */
    scope: z.literal("PENDING").optional(),
    limit: z.number().int().min(1).max(5000).optional(),
  })
  .superRefine((value, ctx) => {
    const hasIds = Boolean(value.emailIds?.length);
    const hasScope = value.scope === "PENDING";
    if (hasIds === hasScope) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Provide either emailIds or scope PENDING",
      });
    }
  });

export const exportSchema = z.object({
  scope: z.enum(["FILTERED", "SELECTED", "WITH_EMAIL", "VERIFIED_ONLY", "WITHOUT_EMAIL", "JOB", "CONTACT_LIST"]),
  creatorIds: z.array(z.string()).max(5000).optional(),
  listId: z.string().optional(),
  jobId: z.string().optional(),
  filters: z
    .object({
      q: z.string().optional(),
      country: z.string().optional(),
      emailStatus: z.string().optional(),
      minSubscribers: z.number().optional(),
      maxSubscribers: z.number().optional(),
    })
    .optional(),
});

export const contactListSchema = z.object({
  name: z.string().trim().min(1).max(120),
  notes: z.string().trim().max(2000).optional(),
});

export const listMembersSchema = z.object({
  creatorIds: z.array(z.string().min(1)).min(1).max(1000),
  action: z.enum(["add", "remove"]).default("add"),
});

export const mergeListsSchema = z.object({
  sourceListId: z.string().min(1),
  excludeDuplicateEmails: z.boolean().default(true),
});

export const retentionSchema = z.object({
  exportRetentionDays: z.number().int().min(1).max(3650),
  creatorRetentionDays: z.number().int().min(0).max(3650),
});

export const catalogSourceSchema = z.object({
  catalogSource: z.enum(["youtube", "invidious"]),
});

export const bounceSenderSchema = z.object({
  bounceSenderEmail: z.string().trim().max(200).refine((value) => value === "" || z.string().email().safeParse(value).success, "Enter an email address"),
});

export const importConfirmSchema = z.object({
  token: z.string().min(8),
  mapping: z.record(z.string(), z.enum(["channel_id", "channel_name", "channel_url", "video_url", "country", "subscriber_count", "website_url", "email", "ignore"])),
  duplicateStrategy: z.enum(["SKIP", "UPDATE", "MERGE"]),
});

export const bulkCreatorSchema = z.object({
  action: z.enum(["hide", "delete", "restore"]),
  creatorIds: z.array(z.string().min(1)).min(1).max(500),
});

export const userSchema = z.object({
  email: z.string().trim().email().max(200),
  name: z.string().trim().min(1).max(120),
  password: z.string().min(8).max(200),
  role: z.enum(["ADMIN", "MEMBER"]).default("MEMBER"),
});

export function optionalEnvString(value: unknown) {
  return empty(value);
}
