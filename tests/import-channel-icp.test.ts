import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ImportRow } from "@/lib/csv";
import { discardCreatorIfUnreachable, creatorHasUsableEmail } from "@/lib/creators/contact";
import { readSpokenLanguage } from "@/lib/icp/confirm-spoken";
import { importRow } from "@/lib/jobs/import";
import { writeChannelIcp } from "@/lib/icp/channel-icp";
import { createYouTubeClient } from "@/lib/youtube/client";

const db = vi.hoisted(() => ({
  prisma: {
    creator: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    dedupEvent: { create: vi.fn() },
    emailContact: { findUnique: vi.fn(), create: vi.fn() },
    apiUsage: { create: vi.fn(), aggregate: vi.fn() },
    appSetting: { findUnique: vi.fn() },
  },
}));

vi.mock("@/lib/db", () => ({
  prisma: db.prisma,
  isUniqueViolation: () => false,
}));

vi.mock("@/lib/creators/contact", () => ({
  discardCreatorIfUnreachable: vi.fn(),
  creatorHasUsableEmail: vi.fn(),
  USABLE_CONTACT: {},
  hasPublicContact: vi.fn(),
}));

vi.mock("@/lib/email/discovery", () => ({
  EmailDiscoveryService: class {
    async discover() {
      return {
        website: { officialWebsiteUrl: null, websiteStatus: "UNAVAILABLE", websiteEvidence: "", hubs: [] },
        emails: [],
        socials: {},
        notes: [],
      };
    }
  },
}));

vi.mock("@/lib/jobs/discover", () => ({
  applyEmailOutcome: vi.fn().mockResolvedValue(0),
}));

vi.mock("@/lib/icp/channel-icp", () => ({
  writeChannelIcp: vi.fn(),
}));

vi.mock("@/lib/icp/confirm-spoken", () => ({
  readSpokenLanguage: vi.fn(),
}));

vi.mock("@/lib/youtube/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/youtube/client")>()),
  createYouTubeClient: vi.fn(),
}));

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@/lib/jobs/progress", () => ({
  isCancelled: vi.fn(),
  markRunning: vi.fn(),
  recordJobError: vi.fn(),
  refreshJobCounts: vi.fn(),
  updateProgress: vi.fn(),
}));

vi.mock("@/lib/paths", () => ({
  ensureDataDirs: vi.fn(),
  paths: { imports: "/tmp", uploads: "/tmp" },
}));

const CHANNEL_ID = "UCsyWQ6m4lbfir1Z3deNAIcw";

const row: ImportRow = {
  rowNumber: 2,
  channelId: null,
  channelName: "Salut Les Noobs",
  channelUrl: `https://www.youtube.com/channel/${CHANNEL_ID}`,
  videoUrl: null,
  country: "FR",
  subscriberCount: 95700,
  websiteUrl: null,
  email: "hello@example.com",
  instagramUrl: null,
  twitterUrl: null,
  tiktokUrl: null,
};

const profile = {
  name: "Gamers francophones",
  description: "Joueurs francophones.",
  interests: ["jeux vidéo"],
  problems: [],
  goals: [],
  useCases: [],
  productCategories: [],
};

const youtube = {
  listChannels: vi.fn(),
  channelForHandle: vi.fn(),
  channelIdForVideo: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(createYouTubeClient).mockReturnValue(youtube as unknown as ReturnType<typeof createYouTubeClient>);
  vi.mocked(writeChannelIcp).mockResolvedValue(profile);
  youtube.listChannels.mockResolvedValue([
    {
      id: CHANNEL_ID,
      title: "Salut Les Noobs",
      description: "Chaîne de jeux vidéo.",
      customUrl: "@saluslesnoobs",
      country: "FR",
      subscriberCount: 95700,
      keywords: ["jeux", "noobs"],
      thumbnailUrl: null,
      defaultLanguage: null,
      subscriberVisibility: "PUBLIC",
      videoCount: 10,
      viewCount: "1000",
      uploadsPlaylistId: null,
    },
  ]);
  db.prisma.dedupEvent.create.mockResolvedValue({});
  db.prisma.apiUsage.create.mockResolvedValue({});
  db.prisma.apiUsage.aggregate.mockResolvedValue({ _sum: { units: 0 } });
  db.prisma.appSetting.findUnique.mockResolvedValue(null);
  db.prisma.appSetting.findUnique.mockResolvedValue(null);
  vi.mocked(readSpokenLanguage).mockResolvedValue({
    language: "fr",
    conclusive: true,
    countries: "FR",
    averageViews: 1200,
    lastActiveAt: "2026-11-01T00:00:00.000Z",
    publishesLongForm: true,
    publishesShorts: false,
    recentPublicVideos: [{ id: "v1", title: "Une vidéo", description: "Jeux", publishedAt: "2026-11-01T00:00:00.000Z" }],
  });
  vi.mocked(discardCreatorIfUnreachable).mockResolvedValue(false);
  vi.mocked(creatorHasUsableEmail).mockResolvedValue(true);
  db.prisma.emailContact.findUnique.mockResolvedValue(null);
  db.prisma.emailContact.create.mockResolvedValue({});
});

const completeCriteria = {
  languageCheckedAt: new Date("2026-11-01T00:00:00.000Z"),
  languageReadVersion: 2,
  contentCountries: "FR",
  averageViews: 1200,
  lastActiveAt: new Date("2026-11-01T00:00:00.000Z"),
  recentPublicVideos: [{ id: "v1", title: "Une vidéo", description: "Jeux", publishedAt: "2026-11-01T00:00:00.000Z" }],
  publishesLongForm: true,
  publishesShorts: false,
};

describe("CSV import builds the channel ICP", () => {
  it("stores a channel ICP on a new creator, built from YouTube details", async () => {
    db.prisma.creator.findUnique.mockResolvedValue(null);
    db.prisma.creator.create.mockResolvedValue({ id: "c1" });

    await importRow(row, "SKIP");

    expect(youtube.listChannels).toHaveBeenCalledWith([CHANNEL_ID]);
    expect(writeChannelIcp).toHaveBeenCalledWith(
      expect.objectContaining({ id: CHANNEL_ID, description: "Chaîne de jeux vidéo.", keywords: ["jeux", "noobs"] }),
    );
    expect(db.prisma.creator.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ channelIcp: profile }) }),
    );
    expect(readSpokenLanguage).toHaveBeenCalledWith(youtube, CHANNEL_ID, undefined, undefined);
    expect(db.prisma.creator.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "c1" },
        data: expect.objectContaining({
          language: "fr",
          contentCountries: "FR",
          averageViews: 1200,
          publishesLongForm: true,
          publishesShorts: false,
          recentPublicVideos: expect.arrayContaining([expect.objectContaining({ id: "v1" })]),
        }),
      }),
    );
  });

  it("fills the ICP of an existing creator that has none, even with SKIP", async () => {
    db.prisma.creator.findUnique.mockResolvedValue({
      id: "c1",
      channelIcp: null,
      channelName: "Salut Les Noobs",
      description: "",
      channelUrl: `https://www.youtube.com/channel/${CHANNEL_ID}`,
      officialWebsiteUrl: null,
      instagramUrl: null,
      twitterUrl: null,
      tiktokUrl: null,
      emails: [],
      ...completeCriteria,
      languageCheckedAt: null,
      languageReadVersion: 0,
    });

    const result = await importRow(row, "SKIP");

    expect(result.duplicate).toBe(true);
    expect(writeChannelIcp).toHaveBeenCalledTimes(1);
    expect(readSpokenLanguage).toHaveBeenCalled();
    expect(db.prisma.creator.create).not.toHaveBeenCalled();
    expect(discardCreatorIfUnreachable).toHaveBeenCalledWith("c1");
  });

  it("does not recompute the ICP of an existing creator that already has one under SKIP", async () => {
    db.prisma.creator.findUnique.mockResolvedValue({
      id: "c1",
      channelIcp: profile,
      channelName: "Salut Les Noobs",
      description: "",
      channelUrl: `https://www.youtube.com/channel/${CHANNEL_ID}`,
      officialWebsiteUrl: null,
      instagramUrl: null,
      twitterUrl: null,
      tiktokUrl: null,
      emails: [{ id: "e1" }],
      ...completeCriteria,
    });

    const result = await importRow(row, "SKIP");

    expect(result.duplicate).toBe(true);
    expect(writeChannelIcp).not.toHaveBeenCalled();
    expect(readSpokenLanguage).not.toHaveBeenCalled();
    expect(discardCreatorIfUnreachable).toHaveBeenCalledWith("c1");
  });

  it("rejects a new creator when no usable public contact is found", async () => {
    db.prisma.creator.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValue({
        id: "c1",
        description: "",
        channelUrl: `https://www.youtube.com/channel/${CHANNEL_ID}`,
        officialWebsiteUrl: null,
        instagramUrl: null,
        twitterUrl: null,
        tiktokUrl: null,
        emails: [],
      });
    db.prisma.creator.create.mockResolvedValue({ id: "c1" });
    vi.mocked(discardCreatorIfUnreachable).mockResolvedValue(true);

    await expect(importRow({ ...row, email: null }, "SKIP")).rejects.toThrow(/No usable public contact/);
    expect(discardCreatorIfUnreachable).toHaveBeenCalledWith("c1");
  });
});
