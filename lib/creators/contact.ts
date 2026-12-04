import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { ICP_MAX_SUBSCRIBERS, ICP_MIN_SUBSCRIBERS } from "@/lib/icp/audience";

const UNUSABLE_EMAIL = ["INVALID", "NOT_FOUND"] as const;

function filled(value: string | null | undefined) {
  return Boolean(value && value.trim());
}

/** Prisma filter: at least one usable public email or a filled social profile. */
export const USABLE_CONTACT: Prisma.CreatorWhereInput = {
  OR: [
    {
      emails: {
        some: {
          verificationStatus: { notIn: [...UNUSABLE_EMAIL] },
          emailAddress: { not: "" },
        },
      },
    },
    { AND: [{ instagramUrl: { not: null } }, { NOT: { instagramUrl: "" } }] },
    { AND: [{ twitterUrl: { not: null } }, { NOT: { twitterUrl: "" } }] },
    { AND: [{ tiktokUrl: { not: null } }, { NOT: { tiktokUrl: "" } }] },
  ],
};

/**
 * Creators the ICP catalog can propose: public 5k–1M audience, channel ICP,
 * and a reachable contact (email or social). Same bar as catalog reuse.
 */
export const MATCHABLE_FOR_ICP: Prisma.CreatorWhereInput = {
  hidden: false,
  subscriberVisibility: "PUBLIC",
  subscriberCount: { gte: ICP_MIN_SUBSCRIBERS, lte: ICP_MAX_SUBSCRIBERS },
  channelIcp: { not: Prisma.DbNull },
  AND: [USABLE_CONTACT],
};

export function hasPublicContact(row: {
  instagramUrl?: string | null;
  twitterUrl?: string | null;
  tiktokUrl?: string | null;
  /** Count of emails that are not INVALID / NOT_FOUND. */
  emailCount?: number;
}) {
  return (row.emailCount ?? 0) > 0 || filled(row.instagramUrl) || filled(row.twitterUrl) || filled(row.tiktokUrl);
}

function hasChannelIcp(value: unknown) {
  return value != null && value !== Prisma.DbNull;
}

/**
 * Whether a saved creator has an address an advertiser could write to.
 * Same bar as `discardCreatorIfUnreachable`: INVALID / NOT_FOUND do not count.
 */
export async function creatorHasUsableEmail(creatorId: string): Promise<boolean> {
  const creator = await prisma.creator.findUnique({
    where: { id: creatorId },
    select: {
      emails: {
        where: { verificationStatus: { notIn: [...UNUSABLE_EMAIL] }, emailAddress: { not: "" } },
        select: { id: true },
        take: 1,
      },
    },
  });
  return (creator?.emails.length ?? 0) > 0;
}

/**
 * Drop a creator when there is no usable public contact, or when channel ICP is missing.
 * INVALID / NOT_FOUND emails do not count as contact.
 */
export async function discardCreatorIfUnreachable(creatorId: string): Promise<boolean> {
  const creator = await prisma.creator.findUnique({
    where: { id: creatorId },
    select: {
      id: true,
      channelIcp: true,
      instagramUrl: true,
      twitterUrl: true,
      tiktokUrl: true,
      emails: {
        where: { verificationStatus: { notIn: [...UNUSABLE_EMAIL] } },
        select: { id: true },
        take: 1,
      },
    },
  });
  if (!creator) return false;
  const reachable = hasPublicContact({
    instagramUrl: creator.instagramUrl,
    twitterUrl: creator.twitterUrl,
    tiktokUrl: creator.tiktokUrl,
    emailCount: creator.emails.length,
  });
  if (reachable && hasChannelIcp(creator.channelIcp)) return false;
  await prisma.jobItem.updateMany({ where: { creatorId }, data: { creatorId: null } });
  await prisma.creator.delete({ where: { id: creatorId } });
  return true;
}
