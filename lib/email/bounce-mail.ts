/** The Settings value used as the From address for a delivery check. */
export const BOUNCE_SENDER_KEY = "bounceSenderEmail";

const MISSING_ADDRESS = /5\.1\.1|does not exist|user unknown|no such user|adresse introuvable|recipient address rejected/i;

/** The address a delivery report says it could not reach. */
export function failedRecipient(body: string): string | null {
  const named = body.match(/Final-Recipient:\s*rfc822;\s*<?([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})>?/i);
  if (named?.[1]) return named[1].toLowerCase();
  const emails = body.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) ?? [];
  const recipient = emails.find((email) => !/mailer-daemon|postmaster/i.test(email));
  return recipient ? recipient.toLowerCase() : null;
}

/** Gmail says the mailbox itself does not exist. Other failures stay untouched. */
export function addressMissing(body: string): boolean {
  return MISSING_ADDRESS.test(body);
}
