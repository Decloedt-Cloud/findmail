import { describe, expect, it, vi } from "vitest";
import { enrichVideoDescriptions } from "@/lib/icp/confirm-spoken";
import type { CatalogClient, YouTubeVideoDetails } from "@/lib/youtube/client";

function video(id: string, description = ""): YouTubeVideoDetails {
  return {
    id,
    title: `Track ${id}`,
    description,
    publishedAt: null,
    viewCount: null,
    privacyStatus: "public",
    liveBroadcastContent: "none",
  };
}

function clientWith(readVideoDetail?: (id: string) => Promise<YouTubeVideoDetails | null>) {
  return { readVideoDetail } as unknown as CatalogClient;
}

describe("video descriptions the channel listing does not carry", () => {
  it("is a no-op when the client already returns descriptions", () => {
    const videos = [video("a"), video("b")];
    /* The Data API returns descriptions in listVideos, so it has no per-video
       reader and must never pay for one here. */
    return expect(enrichVideoDescriptions(clientWith(undefined), videos)).resolves.toBe(videos);
  });

  it("reads only the videos that have no description", async () => {
    const read = vi.fn(async (id: string) => video(id, `French text for ${id}`));
    const videos = [video("a"), video("b", "already here"), video("c")];
    const enriched = await enrichVideoDescriptions(clientWith(read), videos);
    expect(read.mock.calls.map(([id]) => id)).toEqual(["a", "c"]);
    expect(enriched.map((item) => item.description)).toEqual([
      "French text for a",
      "already here",
      "French text for c",
    ]);
  });

  it("caps the reads so one channel cannot spend the budget", async () => {
    const read = vi.fn(async (id: string) => video(id, "text"));
    const videos = Array.from({ length: 12 }, (_, index) => video(`v${index}`));
    await enrichVideoDescriptions(clientWith(read), videos, undefined, 3);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("keeps the titles when a description read fails", async () => {
    const read = vi.fn(async (id: string) => {
      if (id === "b") throw new Error("instance refused");
      return video(id, "text");
    });
    const videos = [video("a"), video("b"), video("c")];
    const enriched = await enrichVideoDescriptions(clientWith(read), videos);
    expect(enriched[0]!.description).toBe("text");
    /* The failed one keeps its original record: a weaker signal, not a crash. */
    expect(enriched[1]!.description).toBe("");
  });
});
