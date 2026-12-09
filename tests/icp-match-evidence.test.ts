import { describe, it, expect } from "vitest";
import { matchEvidenceView, MATCH_EVIDENCE_BAND } from "@/lib/icp/match-evidence";
import { describeJobItem } from "@/lib/jobs/item-outcome";
import { ACTIVE_WINDOW_LABEL } from "@/lib/youtube/qualify";

describe("matchEvidenceView", () => {
  it("marks a matched channel green and names the gate", () => {
    const view = matchEvidenceView("matched");
    expect(view.tone).toBe("green");
    expect(view.outcome).toBe("Matched");
  });

  it("says which band rejected a channel, not just that it was rejected", () => {
    expect(matchEvidenceView("below_minimum").reason).toContain("5");
    expect(matchEvidenceView("above_maximum").reason).toContain("1");
    expect(MATCH_EVIDENCE_BAND).toContain("subscribers");
  });

  it("never reports an unreadable channel as inactive", () => {
    expect(matchEvidenceView("unread").outcome).toBe("Could not read");
    expect(matchEvidenceView("inactive").outcome).toBe("Inactive");
  });

  it("names the activity window it actually applied", () => {
    /* The number used to be typed into the sentence. A window of six months with
       copy that says three makes the job page accuse a channel wrongly. */
    expect(matchEvidenceView("inactive").reason).toBe(`No public upload in the last ${ACTIVE_WINDOW_LABEL}.`);
    expect(ACTIVE_WINDOW_LABEL).toBe("6 months");
  });

  it("gives every kind an outcome and a reason", () => {
    const kinds = [
      "matched",
      "in_band",
      "unread",
      "inactive",
      "language",
      "country",
      "hidden_subscribers",
      "below_minimum",
      "above_maximum",
      "missing_country",
      "outside_region",
      "already_proposed",
      "not_domain_match",
    ] as const;
    for (const kind of kinds) {
      const view = matchEvidenceView(kind);
      expect(view.outcome.length).toBeGreaterThan(0);
      expect(view.reason.length).toBeGreaterThan(0);
    }
  });
});

describe("describeJobItem for MATCH_ICP_CHANNELS", () => {
  it("shows the stored verdict and reason, not a generic Done", () => {
    const view = describeJobItem("MATCH_ICP_CHANNELS", {
      id: "item-1",
      externalKey: "UC123",
      status: "COMPLETED",
      lastError: null,
      result: {
        outcome: "Too small",
        reason: "Under 5000 subscribers.",
        input: { channelName: "Tiny Channel" },
      },
      creatorId: "creator-1",
    });
    expect(view.subject).toBe("Tiny Channel");
    expect(view.outcome).toBe("Too small");
    expect(view.reason).toBe("Under 5000 subscribers.");
    expect(view.tone).toBe("amber");
    expect(view.subjectHref).toBe("/creators/creator-1");
  });

  it("falls back to the channel id when no name was stored", () => {
    const view = describeJobItem("MATCH_ICP_CHANNELS", {
      id: "item-2",
      externalKey: "UC456",
      status: "COMPLETED",
      lastError: null,
      result: { outcome: "Matched", reason: "Both passes agreed." },
      creatorId: null,
    });
    expect(view.subject).toBe("UC456");
    expect(view.outcome).toBe("Matched");
    expect(view.tone).toBe("green");
  });
});
