import { describe, expect, it } from "vitest";
import { addressMissing, failedRecipient } from "@/lib/email/bounce-mail";

describe("gmail bounce", () => {
  it("reads the missing mailbox from a delivery report", () => {
    const body = "Final-Recipient: rfc822; milanontrendlive@gmail.com\n550 5.1.1 The email account does not exist.";
    expect(failedRecipient(body)).toBe("milanontrendlive@gmail.com");
    expect(addressMissing(body)).toBe(true);
  });

  it("leaves a full mailbox out of the missing check", () => {
    const body = "Final-Recipient: rfc822; ada@brand.com\n452 4.2.2 The email account is over quota.";
    expect(failedRecipient(body)).toBe("ada@brand.com");
    expect(addressMissing(body)).toBe(false);
  });
});
