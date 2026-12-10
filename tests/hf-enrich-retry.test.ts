import { describe, expect, it } from "vitest";
import { enrichHfCandidates, type HfCandidateOutcome } from "@/lib/hf/enrich";
import type { HfChannel } from "@/lib/hf/sample";
import { YouTubeApiError, type CatalogClient, type YouTubeChannel } from "@/lib/youtube/client";

function candidate(channelId: string): HfChannel {
  return {
    channelId,
    title: `Channel ${channelId}`,
    country: "FR",
    subscriberCount: 50_000,
    links: { website: "", instagram: "", twitter: "", tiktok: "" },
  };
}

/** Below the catalog floor, so a successful browse settles without a contact crawl. */
function outOfBandChannel(id: string): YouTubeChannel {
  return {
    id,
    title: `Channel ${id}`,
    description: "",
    customUrl: null,
    country: "FR",
    defaultLanguage: "fr",
    thumbnailUrl: null,
    subscriberCount: 10,
    subscriberVisibility: "PUBLIC",
    videoCount: 10,
    viewCount: "1000",
    keywords: [],
    uploadsPlaylistId: null,
  };
}

type Reply = YouTubeChannel | Error;

function clientReplying(replies: Reply[]) {
  let call = 0;
  const listChannels = async () => {
    const reply = replies[Math.min(call, replies.length - 1)];
    call += 1;
    if (reply instanceof Error) throw reply;
    return [reply];
  };
  return { listChannels, calls: () => call };
}

const limited = () => new YouTubeApiError("Invidious request failed (429)", "RETRYABLE", 429);
const timedOut = () =>
  new YouTubeApiError("Invidious request timed out after 30000ms", "RETRYABLE");

describe("a retryable error while browsing", () => {
  it("retries the channel instead of ending the batch", async () => {
    /* Before this, one 429 closed the run: nine hours in, the budget that was
       left was thrown away. The instance is self-hosted, so its burst clears in
       seconds — waiting is cheaper than losing the run. */
    const id = "UCaaaaaaaaaaaaaaaaaaaaaa";
    const client = clientReplying([limited(), outOfBandChannel(id)]);
    const done: HfCandidateOutcome[] = [];

    const { stopped, counters } = await enrichHfCandidates({
      candidates: [candidate(id)],
      existing: new Set(),
      client: client as unknown as CatalogClient,
      commentVideos: 0,
      concurrency: 1,
      maxRunMs: 60_000,
      retryCooldownMs: 0,
      onCandidateDone: (_index, outcome) => {
        done.push(outcome);
      },
    });

    expect(stopped).toBeNull();
    expect(client.calls()).toBe(2);
    expect(done).toEqual(["outOfBand"]);
    expect(counters.checked).toBe(1);
    expect(counters.errors).toBe(0);
  });

  it("stops the batch only once every attempt failed, and leaves the channel pending", async () => {
    const ids = ["UCaaaaaaaaaaaaaaaaaaaaaa", "UCbbbbbbbbbbbbbbbbbbbbbb"];
    const client = clientReplying([limited()]);
    const done: HfCandidateOutcome[] = [];

    const { stopped, counters } = await enrichHfCandidates({
      candidates: ids.map(candidate),
      existing: new Set(),
      client: client as unknown as CatalogClient,
      commentVideos: 0,
      concurrency: 1,
      maxRunMs: 60_000,
      retryCooldownMs: 0,
      retryableAttempts: 2,
      onCandidateDone: (_index, outcome) => {
        done.push(outcome);
      },
    });

    expect(stopped).toBe("rate-limit");
    /* Three attempts on the first channel: the first call and two retries. The
       second channel is never browsed into the same wall. */
    expect(client.calls()).toBe(3);
    /* Nothing is settled: a channel that was never read must stay pending for a
       later run, or it is silently lost. */
    expect(done).toEqual([]);
    expect(counters.checked).toBe(0);
    expect(counters.errors).toBe(0);
  });

  it("names a timeout as a network failure, not as rate limiting", async () => {
    /* Both arrive as `RETRYABLE`, so the old code blamed the pacing for a slow
       or dead instance and sent the operator to tune a gap that was not the
       problem. */
    const client = clientReplying([timedOut()]);

    const { stopped } = await enrichHfCandidates({
      candidates: [candidate("UCaaaaaaaaaaaaaaaaaaaaaa")],
      existing: new Set(),
      client: client as unknown as CatalogClient,
      commentVideos: 0,
      concurrency: 1,
      maxRunMs: 60_000,
      retryCooldownMs: 0,
      retryableAttempts: 0,
    });

    expect(stopped).toBe("network");
  });

  it("stops instead of sleeping through what is left of the run", async () => {
    /* A minute of cooldown inside a run with ten milliseconds left is not a
       retry: it ends the run having crawled nothing. */
    const client = clientReplying([limited()]);

    const { stopped } = await enrichHfCandidates({
      candidates: [candidate("UCaaaaaaaaaaaaaaaaaaaaaa")],
      existing: new Set(),
      client: client as unknown as CatalogClient,
      commentVideos: 0,
      concurrency: 1,
      maxRunMs: 10,
      retryCooldownMs: 60_000,
    });

    expect(stopped).toBe("rate-limit");
    expect(client.calls()).toBe(1);
  });
});
