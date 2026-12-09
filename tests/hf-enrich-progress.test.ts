import { describe, expect, it } from "vitest";
import { enrichHfCandidates, type HfIngestCounters } from "@/lib/hf/enrich";
import type { CatalogClient } from "@/lib/youtube/client";
import type { HfChannel } from "@/lib/hf/sample";

function candidate(channelId: string): HfChannel {
  return {
    channelId,
    title: `Channel ${channelId}`,
    country: "FR",
    subscriberCount: 50_000,
    links: { website: "", instagram: "", twitter: "", tiktok: "" },
  };
}

describe("Hugging Face enrich progress", () => {
  it("hands the live counters to onProgress as they advance", async () => {
    /* The job writes these counters to the job row on every callback. It used to
       ignore the argument and publish its own untouched object, so a run that
       was browsing channels showed 0/target and "0 kept" until it finished.
       This pins the contract the dashboard depends on: `checked` moves during
       the loop, not only at the end. */
    const seen: HfIngestCounters[] = [];
    const candidates = [candidate("UCaaaaaaaaaaaaaaaaaaaaaa"), candidate("UCbbbbbbbbbbbbbbbbbbbbbb")];

    const { counters } = await enrichHfCandidates({
      candidates,
      // Both already stored: the duplicate path needs no catalog call.
      existing: new Set(candidates.map((channel) => channel.channelId)),
      client: {} as CatalogClient,
      commentVideos: 0,
      concurrency: 2,
      maxRunMs: 60_000,
      onProgress: (live) => {
        seen.push({ ...live });
      },
    });

    expect(seen).toHaveLength(2);
    expect(seen[0]?.checked).toBe(1);
    expect(seen[1]?.checked).toBe(2);
    expect(counters.duplicates).toBe(2);
  });

  it("reports each settled candidate so the job can record it", async () => {
    /* The job writes one row per settled channel, and a resumed run starts from
       the rows that are still pending. That only works if every candidate is
       reported exactly once, with the bucket it fell into — an unreported
       candidate is browsed again on the next execution. */
    const done: { index: number; outcome: string }[] = [];
    const candidates = [candidate("UCaaaaaaaaaaaaaaaaaaaaaa"), candidate("UCbbbbbbbbbbbbbbbbbbbbbb")];

    const { stopped } = await enrichHfCandidates({
      candidates,
      existing: new Set(candidates.map((channel) => channel.channelId)),
      client: {} as CatalogClient,
      commentVideos: 0,
      concurrency: 2,
      maxRunMs: 60_000,
      onCandidateDone: (index, outcome) => {
        done.push({ index, outcome });
      },
    });

    expect(stopped).toBeNull();
    expect(done).toEqual(
      expect.arrayContaining([
        { index: 0, outcome: "duplicate" },
        { index: 1, outcome: "duplicate" },
      ]),
    );
    expect(done).toHaveLength(2);
  });

  it("reports nothing when the budget stops the batch before a candidate", async () => {
    /* A candidate the run never reached must stay pending. Reporting it would
       settle a channel nobody browsed. */
    const done: number[] = [];

    const { stopped, counters } = await enrichHfCandidates({
      candidates: [candidate("UCaaaaaaaaaaaaaaaaaaaaaa")],
      existing: new Set(["UCaaaaaaaaaaaaaaaaaaaaaa"]),
      client: {} as CatalogClient,
      commentVideos: 0,
      concurrency: 1,
      maxRunMs: -1,
      onCandidateDone: (index) => {
        done.push(index);
      },
    });

    expect(stopped).toBe("budget");
    expect(done).toEqual([]);
    expect(counters.checked).toBe(0);
  });
});
