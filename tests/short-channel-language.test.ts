import { describe, expect, it, vi } from "vitest";
import { readSpokenLanguage } from "@/lib/icp/confirm-spoken";
import type { CatalogClient, YouTubeChannel, YouTubeVideoDetails } from "@/lib/youtube/client";

function video(id: string, description = ""): YouTubeVideoDetails {
  return {
    id,
    title: `Episode ${id}`,
    description,
    publishedAt: new Date().toISOString(),
    viewCount: 1000,
    privacyStatus: "public",
    liveBroadcastContent: "none",
    duration: "PT30S",
  };
}

function shortChannelClient(count: number) {
  const channel: YouTubeChannel = {
    id: "UCshort",
    title: "Short channel",
    description: "",
    customUrl: null,
    country: null,
    defaultLanguage: null,
    thumbnailUrl: null,
    subscriberCount: 10_000,
    subscriberVisibility: "PUBLIC",
    videoCount: count,
    viewCount: "10000",
    keywords: [],
    uploadsPlaylistId: "iv:UCshort",
  };
  const videos = Array.from({ length: count }, (_, index) => video(`v${index}`));
  const readVideoDetail = vi.fn(async (id: string) => video(id));
  const client = {
    listChannels: async () => [channel],
    listUploads: async () => videos.map((item) => ({ videoId: item.id, title: item.title, publishedAt: item.publishedAt })),
    listVideos: async () => videos,
    readVideoDetail,
    listCommentTexts: async () => [],
  } as unknown as CatalogClient;
  return { client, readVideoDetail };
}

describe("a short channel whose uploads name no language", () => {
  it("reads every description, not the 5-video sample, and settles as complete", async () => {
    const { client, readVideoDetail } = shortChannelClient(7);
    const spoken = await readSpokenLanguage(client, "UCshort");
    expect(readVideoDetail).toHaveBeenCalledTimes(7);
    expect(spoken.language).toBeNull();
    expect(spoken.conclusive).toBe(true);
  });

  it("settles a channel that has no uploads at all", async () => {
    const { client, readVideoDetail } = shortChannelClient(0);
    const spoken = await readSpokenLanguage(client, "UCshort");
    expect(readVideoDetail).not.toHaveBeenCalled();
    expect(spoken.language).toBeNull();
    expect(spoken.conclusive).toBe(true);
  });
});
