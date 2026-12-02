import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  prisma: {
    emailContact: { findMany: vi.fn(), update: vi.fn() },
  },
  discardCreatorIfUnreachable: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: db.prisma }));
vi.mock("@/lib/creators/contact", () => ({
  discardCreatorIfUnreachable: (...args: unknown[]) => db.discardCreatorIfUnreachable(...args),
}));

import { markInviteEmailsMissing } from "@/lib/integrations/email-bounces";

describe("markInviteEmailsMissing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.prisma.emailContact.update.mockResolvedValue({});
    db.discardCreatorIfUnreachable.mockResolvedValue(true);
  });

  it("marks usable emails invalid and drops creators left unreachable", async () => {
    db.prisma.emailContact.findMany.mockResolvedValue([
      { id: "e1", creatorId: "c1", verificationStatus: "VERIFIED" },
      { id: "e2", creatorId: "c1", verificationStatus: "SYNTAX_VALID" },
    ]);

    const result = await markInviteEmailsMissing(["Ada@Brand.TEST", "not-an-email"]);

    expect(db.prisma.emailContact.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { normalizedEmail: { in: ["ada@brand.test"] } } }),
    );
    expect(db.prisma.emailContact.update).toHaveBeenCalledTimes(2);
    expect(db.discardCreatorIfUnreachable).toHaveBeenCalledWith("c1");
    expect(result).toEqual({ marked: 2, dropped: 1, matched: 2 });
  });

  it("still checks creators whose emails were already invalid", async () => {
    db.prisma.emailContact.findMany.mockResolvedValue([
      { id: "e1", creatorId: "c2", verificationStatus: "INVALID" },
    ]);

    const result = await markInviteEmailsMissing(["gone@brand.test"]);

    expect(db.prisma.emailContact.update).not.toHaveBeenCalled();
    expect(db.discardCreatorIfUnreachable).toHaveBeenCalledWith("c2");
    expect(result).toEqual({ marked: 0, dropped: 1, matched: 1 });
  });
});
