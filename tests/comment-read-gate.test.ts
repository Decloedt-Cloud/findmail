import { describe, expect, it, vi } from "vitest";
import { readSpokenLanguage } from "@/lib/icp/confirm-spoken";
import type { CatalogClient, YouTubeChannel, YouTubeVideoDetails } from "@/lib/youtube/client";

function video(id: string, title: string, description = ""): YouTubeVideoDetails {
  return {
    id,
    title,
    description,
    publishedAt: new Date().toISOString(),
    viewCount: 1000,
    privacyStatus: "public",
    liveBroadcastContent: "none",
    duration: "PT10M",
  };
}

function client(videos: YouTubeVideoDetails[]) {
  const channel: YouTubeChannel = {
    id: "UCgate",
    title: "Channel",
    description: "",
    customUrl: null,
    country: null,
    defaultLanguage: null,
    thumbnailUrl: null,
    subscriberCount: 10_000,
    subscriberVisibility: "PUBLIC",
    videoCount: videos.length,
    viewCount: "100000",
    keywords: [],
    uploadsPlaylistId: "iv:UCgate",
  };
  const listCommentTexts = vi.fn(async (_videoId: string) => [] as string[]);
  const catalog = {
    listChannels: async () => [channel],
    listUploads: async () => videos.map((item) => ({ videoId: item.id, title: item.title, publishedAt: item.publishedAt })),
    listVideos: async () => videos,
    listCommentTexts,
  } as unknown as CatalogClient;
  return { catalog, listCommentTexts };
}

describe("comment reads are a language fallback", () => {
  it("skips comments when the titles already name a language", async () => {
    const videos = Array.from({ length: 12 }, (_, index) =>
      video(`v${index}`, `How to grow on YouTube with strategy ${index}`),
    );
    const { catalog, listCommentTexts } = client(videos);
    const spoken = await readSpokenLanguage(catalog, "UCgate");
    expect(spoken.language).toContain("en");
    expect(listCommentTexts).not.toHaveBeenCalled();
  });

  it("reads at most three videos' comments when texts name no language", async () => {
    const videos = Array.from({ length: 20 }, (_, index) =>
      video(`v${index}`, `Episode ${index}`, "GTX 4090"),
    );
    const { catalog, listCommentTexts } = client(videos);
    const spoken = await readSpokenLanguage(catalog, "UCgate");
    expect(spoken.language).toBeNull();
    expect(listCommentTexts).toHaveBeenCalledTimes(3);
    expect(listCommentTexts.mock.calls.map(([id]) => id)).toEqual(["v0", "v1", "v2"]);
  });

  it("skips comments when the caller caps comment reads at zero", async () => {
    const videos = Array.from({ length: 12 }, (_, index) =>
      video(`v${index}`, `Episode ${index}`, "GTX 4090"),
    );
    const { catalog, listCommentTexts } = client(videos);
    await readSpokenLanguage(catalog, "UCgate", undefined, { commentVideos: 0 });
    expect(listCommentTexts).not.toHaveBeenCalled();
  });
});
