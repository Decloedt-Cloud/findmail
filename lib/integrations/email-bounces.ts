import { discardCreatorIfUnreachable, reopenContactSearch } from "@/lib/creators/contact";
import { prisma } from "@/lib/db";
import { transitionEmailStatus, type EmailVerificationStatus } from "@/lib/email/status";

function normalizeEmails(emails: string[]) {
  return [
    ...new Set(
      emails
        .map((email) => email.trim().toLowerCase())
        .filter((email) => /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email)),
    ),
  ].slice(0, 100);
}

/**
 * Wayo Ads invitation bounce: the mailbox does not exist.
 * Marks matching catalog emails INVALID and drops creators left without contact/ICP.
 */
export async function markInviteEmailsMissing(emails: string[]) {
  const normalized = normalizeEmails(emails);
  if (normalized.length === 0) return { marked: 0, dropped: 0, matched: 0 };

  const rows = await prisma.emailContact.findMany({
    where: { normalizedEmail: { in: normalized } },
    select: { id: true, creatorId: true, verificationStatus: true },
  });

  const creators = new Set<string>();
  let marked = 0;
  for (const row of rows) {
    creators.add(row.creatorId);
    if (row.verificationStatus === "INVALID" || row.verificationStatus === "NOT_FOUND") continue;
    try {
      const next = transitionEmailStatus(row.verificationStatus as EmailVerificationStatus, "INVALID");
      await prisma.emailContact.update({
        where: { id: row.id },
        data: {
          verificationStatus: next,
          verificationProvider: "wayo-ads-invite",
          verifiedAt: new Date(),
          provenanceNote: "Wayo Ads invitation bounce: the mailbox does not exist (Gmail or Instantly).",
        },
      });
      marked += 1;
    } catch {
      // Status locked (e.g. NOT_FOUND). Still try to drop the creator below.
    }
  }

  let dropped = 0;
  for (const creatorId of creators) {
    /* The address that just died is the one the crawl found, so the status says
       FOUND and the crawl would never run again. Reopen the site first, then ask
       whether anything is left. */
    await reopenContactSearch(creatorId);
    /* The bounce feed names addresses, not creators: the invitee may be a catalog
       row a running match is about to propose. */
    if (await discardCreatorIfUnreachable(creatorId, { fromSharedPool: true, keepForContactSearch: true })) {
      dropped += 1;
    }
  }

  return { marked, dropped, matched: rows.length };
}
