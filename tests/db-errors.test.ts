import { describe, expect, it } from "vitest";
import { isMissingRelatedRecord, isUniqueViolation } from "@/lib/db";

describe("prisma error classification", () => {
  it("recognises a row deleted between the read and the write", () => {
    /* The worker runs several jobs at once: the ICP backfill discards a creator
       while a match still holds its id. P2003 is the foreign key, P2025 the
       update target that is gone. */
    expect(isMissingRelatedRecord({ code: "P2003" })).toBe(true);
    expect(isMissingRelatedRecord({ code: "P2025" })).toBe(true);
  });

  it("is false for anything else, so a real failure still surfaces", () => {
    expect(isMissingRelatedRecord({ code: "P2002" })).toBe(false);
    expect(isMissingRelatedRecord(new Error("connection lost"))).toBe(false);
    expect(isMissingRelatedRecord(null)).toBe(false);
    expect(isMissingRelatedRecord(undefined)).toBe(false);
    /* A duplicate key is a different problem with its own helper. */
    expect(isUniqueViolation({ code: "P2002" })).toBe(true);
    expect(isUniqueViolation({ code: "P2003" })).toBe(false);
  });
});
