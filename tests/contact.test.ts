import { beforeEach, describe, expect, it, vi } from "vitest";

const findUnique = vi.fn();
const updateMany = vi.fn();
const deleteMany = vi.fn();
const creatorUpdateMany = vi.fn();
const countJobs = vi.fn();

vi.mock("@/lib/db", () => ({
  prisma: {
    creator: {
      findUnique: (...args: unknown[]) => findUnique(...args),
      deleteMany: (...args: unknown[]) => deleteMany(...args),
      updateMany: (...args: unknown[]) => creatorUpdateMany(...args),
    },
    jobItem: {
      updateMany: (...args: unknown[]) => updateMany(...args),
    },
    processingJob: {
      count: (...args: unknown[]) => countJobs(...args),
    },
  },
}));

import { countsAsUsableContact, discardCreatorIfUnreachable, hasContactPath, hasPublicContact, reopenContactSearch, USABLE_CONTACT } from "@/lib/creators/contact";

/** A row the cleanup may delete: old enough that no run still holds it. */
const settled = new Date(Date.now() - 60 * 60 * 1000);

describe("USABLE_CONTACT", () => {
  /* The bar is a SQL predicate, so the refusal has to live in it — a filter
     applied only in memory would leave every `creators.some(...)` query (the
     match catalog, the reuse pool, the fill pool, the crawl queue) unchanged. */
  it("refuses an address that belongs to somebody else", () => {
    const branches = (USABLE_CONTACT.OR ?? []) as {
      emails?: { some?: { verificationStatus?: { notIn?: string[] }; isThirdParty?: boolean } };
    }[];
    const emailBranch = branches.find((branch) => branch.emails?.some);
    expect(emailBranch?.emails?.some?.isThirdParty).toBe(false);
    expect(emailBranch?.emails?.some?.verificationStatus?.notIn).toEqual(["INVALID", "NOT_FOUND"]);
  });
});

describe("countsAsUsableContact", () => {
  /* The preview in `db:backfill-third-party` reads this to answer "who stops
     being proposable?", and the first version of that preview asked the
     database instead — before the write, so every row still said `false` and
     the answer was always "nobody". */
  it("mirrors USABLE_CONTACT: a dead, blank or third-party address is no contact", () => {
    const creator = (emails: Parameters<typeof countsAsUsableContact>[0]["emails"], socials = {}) =>
      countsAsUsableContact({
        instagramUrl: null,
        twitterUrl: null,
        tiktokUrl: null,
        ...socials,
        emails,
      });

    expect(creator([{ verificationStatus: "SYNTAX_VALID", isThirdParty: false, emailAddress: "ada@brand.com" }])).toBe(true);
    expect(creator([{ verificationStatus: "SYNTAX_VALID", isThirdParty: true, emailAddress: "support@paypal.com" }])).toBe(false);
    expect(creator([{ verificationStatus: "INVALID", isThirdParty: false, emailAddress: "gone@brand.com" }])).toBe(false);
    expect(creator([{ verificationStatus: "VERIFIED", isThirdParty: false, emailAddress: "   " }])).toBe(false);
    expect(creator([])).toBe(false);
    /* A social profile is still a way to reach the channel. */
    expect(creator([], { instagramUrl: "https://instagram.com/ada" })).toBe(true);
    /* One usable address beside a flagged one keeps the creator proposable. */
    expect(
      creator([
        { verificationStatus: "NEEDS_REVIEW", isThirdParty: true, emailAddress: "billetterie@casinodeparis.fr" },
        { verificationStatus: "SYNTAX_VALID", isThirdParty: false, emailAddress: "anne@anne-roumanoff.com" },
      ]),
    ).toBe(true);
  });
});

describe("hasPublicContact", () => {
  it("ignores a zero usable email count without socials", () => {
    expect(hasPublicContact({ emailCount: 0 })).toBe(false);
  });

  it("accepts a usable email or a filled social url", () => {
    expect(hasPublicContact({ emailCount: 1 })).toBe(true);
    expect(hasPublicContact({ instagramUrl: " https://instagram.com/x " })).toBe(true);
    expect(hasPublicContact({ twitterUrl: "" })).toBe(false);
  });

  it("does not treat a website as an address the advertiser can write to", () => {
    /* `officialWebsiteUrl` is where an address can be found, not an address.
       Counting it here would list channels nobody can be invited through. */
    expect(hasPublicContact({ officialWebsiteUrl: "https://ada.test" } as never)).toBe(false);
  });
});

describe("hasContactPath", () => {
  it("keeps a row whose only entry point is its site", () => {
    expect(hasContactPath({ officialWebsiteUrl: "https://ada.test" })).toBe(true);
  });

  it("is narrower than nothing: a blank or missing site is no path", () => {
    expect(hasContactPath({ officialWebsiteUrl: "" })).toBe(false);
    expect(hasContactPath({ officialWebsiteUrl: "   " })).toBe(false);
    expect(hasContactPath({})).toBe(false);
  });

  it("still answers yes for a real address", () => {
    expect(hasContactPath({ emailCount: 1 })).toBe(true);
    expect(hasContactPath({ instagramUrl: "https://instagram.com/x" })).toBe(true);
  });
});

beforeEach(() => {
  findUnique.mockReset();
  updateMany.mockReset();
  deleteMany.mockReset();
  creatorUpdateMany.mockReset();
  countJobs.mockReset();
  /* No match running unless a test says so. */
  countJobs.mockResolvedValue(0);
  creatorUpdateMany.mockResolvedValue({ count: 1 });
});

describe("discardCreatorIfUnreachable", () => {
  it("keeps a creator with usable email and channel icp", async () => {
    findUnique.mockResolvedValue({
      id: "c1",
      createdAt: settled,
      icpChannels: [],
      channelIcp: { name: "Audience" },
      instagramUrl: null,
      twitterUrl: null,
      tiktokUrl: null,
      emails: [{ id: "e1" }],
    });
    expect(await discardCreatorIfUnreachable("c1")).toBe(false);
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it("drops a creator with only INVALID emails and no socials", async () => {
    findUnique.mockResolvedValue({
      id: "c1",
      createdAt: settled,
      icpChannels: [],
      channelIcp: { name: "Audience" },
      instagramUrl: null,
      twitterUrl: null,
      tiktokUrl: null,
      emails: [],
    });
    expect(await discardCreatorIfUnreachable("c1")).toBe(true);
    expect(updateMany).toHaveBeenCalled();
    expect(deleteMany).toHaveBeenCalledWith({ where: { id: "c1" } });
  });

  it("keeps a reachable creator whose profile is not written yet", async () => {
    /* `channelIcp == null` is the ICP backfill's queue (`PENDING`), not a dead
       end. Deleting here destroyed a live contact and the row the backfill was
       about to finish, which is how a batch that ran out of budget lost channels
       it had already found. */
    findUnique.mockResolvedValue({
      id: "c1",
      createdAt: settled,
      icpChannels: [],
      channelIcp: null,
      instagramUrl: "https://instagram.com/x",
      twitterUrl: null,
      tiktokUrl: null,
      emails: [],
    });
    expect(await discardCreatorIfUnreachable("c1")).toBe(false);
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it("keeps a creator whose only entry point is its site", async () => {
    /* The address that worked bounced; the homepage may publish another one.
       Deleting threw away the audience profile, the domain verdict and the
       embedding, and paid to discover the same channel again. */
    findUnique.mockResolvedValue({
      id: "c1",
      createdAt: settled,
      icpChannels: [],
      channelIcp: { name: "Audience" },
      officialWebsiteUrl: "https://ada.test",
      instagramUrl: null,
      twitterUrl: null,
      tiktokUrl: null,
      emails: [],
    });
    expect(await discardCreatorIfUnreachable("c1")).toBe(false);
    expect(deleteMany).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("keeps a site-backed creator that has no profile yet", async () => {
    /* The profile is the ICP backfill's queue, not a reason to delete: it writes
       `channelIcp` for exactly these rows. */
    findUnique.mockResolvedValue({
      id: "c1",
      createdAt: settled,
      icpChannels: [],
      channelIcp: null,
      officialWebsiteUrl: "https://ada.test",
      instagramUrl: null,
      twitterUrl: null,
      tiktokUrl: null,
      emails: [],
    });
    expect(await discardCreatorIfUnreachable("c1")).toBe(false);
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it("still drops a creator with nothing left at all", async () => {
    findUnique.mockResolvedValue({
      id: "c1",
      createdAt: settled,
      icpChannels: [],
      channelIcp: { name: "Audience" },
      officialWebsiteUrl: "",
      instagramUrl: null,
      twitterUrl: null,
      tiktokUrl: null,
      emails: [],
    });
    expect(await discardCreatorIfUnreachable("c1")).toBe(true);
    expect(deleteMany).toHaveBeenCalled();
  });

  it("keeps a creator already linked to an ICP match", async () => {
    /* The link is what the advertiser sees. Its emails are attached later in the
       run, so "no contact yet" is not the same as "never a candidate". */
    findUnique.mockResolvedValue({
      id: "c1",
      createdAt: settled,
      icpChannels: [{ brandIcpId: "icp_1" }],
      channelIcp: null,
      instagramUrl: null,
      twitterUrl: null,
      tiktokUrl: null,
      emails: [],
    });
    expect(await discardCreatorIfUnreachable("c1")).toBe(false);
    expect(deleteMany).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("keeps a young row a shared pool handed out, and drops it once settled", async () => {
    /* The ICP backfill selects `channelIcp == null` across the whole catalog,
       which includes the candidates a match created seconds ago. Deleting one
       mid-run left the match pointing at a row that no longer existed. */
    const young = {
      id: "c1",
      createdAt: new Date(Date.now() - 60 * 1000),
      icpChannels: [],
      channelIcp: null,
      instagramUrl: null,
      twitterUrl: null,
      tiktokUrl: null,
      emails: [],
    };
    findUnique.mockResolvedValue(young);
    expect(await discardCreatorIfUnreachable("c1", { fromSharedPool: true })).toBe(false);
    expect(deleteMany).not.toHaveBeenCalled();

    /* The same row on a later tick is out of the run's reach and leaves. */
    findUnique.mockResolvedValue({ ...young, createdAt: settled });
    expect(await discardCreatorIfUnreachable("c1", { fromSharedPool: true })).toBe(true);
    expect(deleteMany).toHaveBeenCalled();
  });

  it("still drops a young row its own job created", async () => {
    /* Discover, import and harvest created the row: no other run can hold it, so
       the age guard must not keep it. */
    findUnique.mockResolvedValue({
      id: "c1",
      createdAt: new Date(),
      icpChannels: [],
      channelIcp: null,
      instagramUrl: null,
      twitterUrl: null,
      tiktokUrl: null,
      emails: [],
    });
    expect(await discardCreatorIfUnreachable("c1")).toBe(true);
    expect(deleteMany).toHaveBeenCalled();
  });

  it("keeps a settled row while a match run is deciding on it", async () => {
    /* The verifier and the bounce feed read a pool they did not create: an old
       creator can be a candidate of a match that is in its domain gate right now,
       with no link written yet and no ICP attached. */
    findUnique.mockResolvedValue({
      id: "c1",
      createdAt: settled,
      icpChannels: [],
      channelIcp: null,
      instagramUrl: null,
      twitterUrl: null,
      tiktokUrl: null,
      emails: [],
    });
    countJobs.mockResolvedValue(1);
    expect(await discardCreatorIfUnreachable("c1", { fromSharedPool: true })).toBe(false);
    expect(deleteMany).not.toHaveBeenCalled();
    /* Only a match that is still recent counts: a corpse left RUNNING by a
       killed container must not block cleanup forever. */
    expect(countJobs).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        type: "MATCH_ICP_CHANNELS",
        status: "RUNNING",
        startedAt: { gte: expect.any(Date) },
      }),
    }));

    countJobs.mockResolvedValue(0);
    expect(await discardCreatorIfUnreachable("c1", { fromSharedPool: true })).toBe(true);
  });

  it("does not consult the job table when it owns the row", async () => {
    /* Import and harvest created it. Deferring there would report "kept" for a
       channel that has no contact, which is the answer they act on. */
    findUnique.mockResolvedValue({
      id: "c1",
      createdAt: settled,
      icpChannels: [],
      channelIcp: null,
      instagramUrl: null,
      twitterUrl: null,
      tiktokUrl: null,
      emails: [],
    });
    countJobs.mockResolvedValue(1);
    expect(await discardCreatorIfUnreachable("c1")).toBe(true);
    expect(countJobs).not.toHaveBeenCalled();
  });
});

describe("reopenContactSearch", () => {
  it("reopens the crawl for a creator that still has a site", async () => {
    /* `applyEmailOutcome` records FOUND from any stored row, so after a bounce the
       status stayed FOUND with every address INVALID and the crawl never ran
       again. The site is the only reason a retry can succeed. */
    findUnique.mockResolvedValue({ officialWebsiteUrl: "https://ada.test" });
    expect(await reopenContactSearch("c1")).toBe(true);
    expect(creatorUpdateMany).toHaveBeenCalledWith({
      where: { id: "c1", emailSearchStatus: { in: ["FOUND", "NOT_FOUND", "NEEDS_REVIEW"] } },
      data: { emailSearchStatus: "NOT_SEARCHED" },
    });
  });

  it("leaves a creator with no site alone", async () => {
    /* No entry point means the retry would be a request that answers nothing. */
    findUnique.mockResolvedValue({ officialWebsiteUrl: null });
    expect(await reopenContactSearch("c1")).toBe(false);
    expect(creatorUpdateMany).not.toHaveBeenCalled();

    findUnique.mockResolvedValue({ officialWebsiteUrl: "  " });
    expect(await reopenContactSearch("c1")).toBe(false);
    expect(creatorUpdateMany).not.toHaveBeenCalled();
  });

  it("reports false when the row is already queued", async () => {
    findUnique.mockResolvedValue({ officialWebsiteUrl: "https://ada.test" });
    creatorUpdateMany.mockResolvedValue({ count: 0 });
    expect(await reopenContactSearch("c1")).toBe(false);
  });
});
