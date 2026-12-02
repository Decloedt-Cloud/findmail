export type EmailRow = {
  id: string;
  emailAddress: string;
  normalizedEmail: string;
  sourceUrl: string | null;
  sourceType: string;
  extractionMethod: string;
  confidenceStatus: string;
  verificationStatus: string;
  verificationProvider: string | null;
  verifiedAt: string | null;
  isOnOfficialDomain: boolean;
  isGenericInbox: boolean;
  pageTitle: string | null;
  provenanceNote: string | null;
  discoveredAt: string;
};

import type { ChannelIcp } from "@/lib/icp/channel-icp";

export type CreatorRow = {
  id: string;
  youtubeChannelId: string;
  channelName: string;
  channelHandle: string | null;
  channelUrl: string;
  description: string | null;
  country: string | null;
  language: string | null;
  contentCountries: string | null;
  publishesLongForm: boolean | null;
  publishesShorts: boolean | null;
  subscriberCount: number | null;
  subscriberVisibility: string;
  videoCount: number | null;
  viewCount: string | null;
  thumbnailUrl: string | null;
  officialWebsiteUrl: string | null;
  websiteStatus: string;
  websiteEvidence: string | null;
  discoverySource: string;
  emailSearchStatus: string;
  discoveredAt: string;
  averageViews: number | null;
  averageViewsMethod: string | null;
  lastActiveAt: string | null;
  instagramUrl: string | null;
  twitterUrl: string | null;
  tiktokUrl: string | null;
  matchedVideoTitle: string | null;
  matchedVideoUrl: string | null;
  matchedVideoViews: number | null;
  matchedVideoPublishedAt: string | null;
  channelIcp: ChannelIcp | null;
  primaryEmail: EmailRow | null;
  emails?: EmailRow[];
  icps?: { id: string; brandName: string; websiteUrl?: string | null }[];
};

export type JobRow = {
  id: string;
  type: string;
  name: string;
  status: string;
  progress: number;
  totalRecords: number;
  processedRecords: number;
  successCount: number;
  noEmailCount: number;
  failureCount: number;
  duplicatesPrevented: number;
  errorSummary: string | null;
  retryCount: number;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  payload?: {
    outcome?: {
      verified?: number;
      invalid?: number;
      unknown?: number;
      needsReview?: number;
    };
  } | null;
};
