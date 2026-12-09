import "../lib/load-env";
import { fileURLToPath } from "node:url";
import nodemailer from "nodemailer";
import { prisma } from "../lib/db";
import { discardCreatorIfUnreachable, reopenContactSearch } from "../lib/creators/contact";
import { addressMissing, BOUNCE_SENDER_KEY, failedRecipient } from "../lib/email/bounce-mail";
import { inviteImageFiles, creatorInviteEmail, inviteLocale } from "../lib/email/creator-invite";
import { transitionEmailStatus, type EmailVerificationStatus } from "../lib/email/status";

function inviteAttachments(locale: ReturnType<typeof inviteLocale>) {
  return inviteImageFiles(locale).map((file) => ({
    filename: false as const,
    path: fileURLToPath(new URL(`../lib/email/${file.filename}`, import.meta.url)),
    cid: file.cid,
    contentType: "image/png",
    contentDisposition: "inline" as const,
  }));
}

// Usage: npm run db:bounce-verify -- send 20
//        npm run db:bounce-verify -- check
// The From address is the one saved in Settings. SMTP sends the note.
// `check` reads Gmail bounces and marks a missing mailbox invalid.
// Addresses probed long enough ago with no bounce are marked VERIFIED
// (provider gmail-bounce) so the dashboard KPI and Wayo Ads can use them.

const MAX_LOT = 50;
const SEND_GAP_MS = 2000;
/** Wait for a delivery report before treating a probe as delivered. */
const VERIFY_AFTER_MS = 24 * 60 * 60 * 1000;
const CHECK_STATUSES = ["DISCOVERED", "SYNTAX_VALID", "UNKNOWN", "NEEDS_REVIEW", "VERIFIED"] as const;
const PENDING_VERIFY = ["DISCOVERED", "SYNTAX_VALID", "UNKNOWN", "NEEDS_REVIEW"] as const;

function lotSize(): number {
  const bare = process.argv.slice(3).find((arg) => /^\d+$/.test(arg));
  const parsed = Number(bare ?? 20);
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > MAX_LOT) return 0;
  return Math.floor(parsed);
}

function command(): "send" | "check" | null {
  const value = process.argv[2];
  return value === "send" || value === "check" ? value : null;
}

async function senderAddress(): Promise<string> {
  const row = await prisma.appSetting.findUnique({ where: { key: BOUNCE_SENDER_KEY } });
  return row?.value.trim().toLowerCase() ?? "";
}

function smtpReady(): boolean {
  return Boolean(process.env.SMTP_HOST?.trim() && process.env.SMTP_USER?.trim() && process.env.SMTP_PASS);
}

async function sendLot() {
  const sender = await senderAddress();
  if (!sender) {
    console.error("Save a sender address in Settings first.");
    process.exitCode = 1;
    return;
  }
  if (!smtpReady()) {
    console.error("SMTP_HOST, SMTP_USER, and SMTP_PASS are required to send.");
    process.exitCode = 1;
    return;
  }
  const lot = lotSize();
  if (lot === 0) {
    console.error(`The lot is a number from 1 to ${MAX_LOT}.`);
    process.exitCode = 1;
    return;
  }
  const rows = await prisma.emailContact.findMany({
    where: {
      bounceProbeSentAt: null,
      verificationStatus: { in: ["DISCOVERED", "SYNTAX_VALID", "UNKNOWN", "NEEDS_REVIEW"] },
    },
    orderBy: { discoveredAt: "asc" },
    take: lot,
    select: {
      id: true,
      normalizedEmail: true,
      creator: { select: { channelName: true, language: true } },
    },
  });
  console.log(`sending ${rows.length} note(s) from ${sender}`);
  const transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: Number(process.env.SMTP_PORT || 587) === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
  let sent = 0;
  for (const [index, row] of rows.entries()) {
    try {
      const locale = inviteLocale(row.creator.language);
      const invite = creatorInviteEmail({
        locale,
        channelName: row.creator.channelName,
      });
      const result = await transport.sendMail({
        from: `Wayo Ads <${sender}>`,
        to: row.normalizedEmail,
        subject: invite.subject,
        text: invite.text,
        html: invite.html,
        attachments: inviteAttachments(locale),
      });
      await prisma.emailContact.update({
        where: { id: row.id },
        data: { bounceProbeSentAt: new Date(), bounceProbeMessageId: result.messageId ?? null },
      });
      sent += 1;
      console.log(`${index + 1}/${rows.length} ${row.normalizedEmail} sent`);
    } catch (error) {
      console.error(`${row.normalizedEmail} skipped: ${error instanceof Error ? error.message : "send failed"}`);
    }
    if (index < rows.length - 1) await new Promise((resolve) => setTimeout(resolve, SEND_GAP_MS));
  }
  console.log(`sent: ${sent}`);
}

type GmailPart = { mimeType?: string; headers?: { name?: string; value?: string }[]; body?: { data?: string }; parts?: GmailPart[] };

async function gmailToken(): Promise<string | null> {
  const clientId = process.env.GMAIL_CLIENT_ID?.trim();
  const clientSecret = process.env.GMAIL_CLIENT_SECRET?.trim();
  const refreshToken = process.env.GMAIL_REFRESH_TOKEN?.trim();
  if (!clientId || !clientSecret || !refreshToken) return null;
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: "refresh_token" }),
  });
  const body = (await tokenRes.json().catch(() => null)) as { access_token?: string } | null;
  return tokenRes.ok ? body?.access_token ?? null : null;
}

function partText(part: GmailPart | undefined, out: string[]): void {
  if (!part) return;
  if (part.body?.data && part.mimeType === "text/plain") out.push(Buffer.from(part.body.data, "base64url").toString("utf8"));
  for (const child of part.parts ?? []) partText(child, out);
}

async function checkBounces() {
  const token = await gmailToken();
  if (!token) {
    console.error("GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, and GMAIL_REFRESH_TOKEN are required to read bounces.");
    process.exitCode = 1;
    return;
  }
  const query = "from:(mailer-daemon@googlemail.com OR mailer-daemon@google.com) newer_than:14d";
  const listRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=100&q=${encodeURIComponent(query)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const list = (await listRes.json().catch(() => null)) as { messages?: { id: string }[] } | null;
  if (!listRes.ok) {
    console.error("Gmail could not list delivery reports.");
    process.exitCode = 1;
    return;
  }
  let invalid = 0;
  for (const message of list?.messages ?? []) {
    const itemRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(message.id)}?format=full`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const item = (await itemRes.json().catch(() => null)) as { payload?: GmailPart } | null;
    if (!itemRes.ok || !item?.payload) continue;
    const chunks: string[] = [];
    partText(item.payload, chunks);
    const body = chunks.join("\n");
    if (!addressMissing(body)) continue;
    const recipient = failedRecipient(body);
    if (!recipient) continue;
    const rows = await prisma.emailContact.findMany({
      where: { normalizedEmail: recipient, verificationStatus: { in: [...CHECK_STATUSES] } },
      select: { id: true, verificationStatus: true, creatorId: true },
    });
    const touchedCreators = new Set<string>();
    for (const row of rows) {
      const next = transitionEmailStatus(row.verificationStatus as EmailVerificationStatus, "INVALID");
      await prisma.emailContact.update({
        where: { id: row.id },
        data: {
          verificationStatus: next,
          verificationProvider: "gmail-bounce",
          verifiedAt: new Date(),
          provenanceNote: "Gmail reported that this address does not exist.",
        },
      });
      touchedCreators.add(row.creatorId);
      invalid += 1;
      console.log(`${recipient} invalid`);
    }
    for (const creatorId of touchedCreators) {
      /* Same event as the invite-bounce ingestion, so the same decision: the
         status still says FOUND for the address that just died, so the site is
         reopened for the crawl before asking whether anything is left. */
      await reopenContactSearch(creatorId);
      if (await discardCreatorIfUnreachable(creatorId)) {
        console.log(`creator ${creatorId} removed (no usable contact)`);
      }
    }
  }
  console.log(`invalid: ${invalid}`);

  const cutoff = new Date(Date.now() - VERIFY_AFTER_MS);
  const survivors = await prisma.emailContact.findMany({
    where: {
      bounceProbeSentAt: { not: null, lte: cutoff },
      verificationStatus: { in: [...PENDING_VERIFY] },
    },
    select: { id: true, normalizedEmail: true, verificationStatus: true },
    take: 500,
  });
  let verified = 0;
  for (const row of survivors) {
    try {
      const next = transitionEmailStatus(row.verificationStatus as EmailVerificationStatus, "VERIFIED");
      await prisma.emailContact.update({
        where: { id: row.id },
        data: {
          verificationStatus: next,
          verificationProvider: "gmail-bounce",
          verifiedAt: new Date(),
          provenanceNote: "No bounce after the delivery check. Treated as a working mailbox.",
        },
      });
      verified += 1;
      console.log(`${row.normalizedEmail} verified`);
    } catch (error) {
      console.error(
        `${row.normalizedEmail} skipped: ${error instanceof Error ? error.message : "verify failed"}`,
      );
    }
  }
  console.log(`verified: ${verified}`);
}

async function main() {
  const action = command();
  if (action === "send") await sendLot();
  else if (action === "check") await checkBounces();
  else {
    console.error("Usage: npm run db:bounce-verify -- send 20");
    console.error("       npm run db:bounce-verify -- check");
    process.exitCode = 1;
  }
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "delivery check failed");
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
