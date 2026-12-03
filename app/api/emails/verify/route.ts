import { NextResponse } from "next/server";
import { ApiError, enforceRateLimit, jsonError, readJson, requireUser } from "@/lib/api";
import { audit } from "@/lib/audit";
import { integrationStatus } from "@/lib/config";
import { prisma } from "@/lib/db";
import { pendingVerificationWhere } from "@/lib/email/pending";
import { queueJob } from "@/lib/jobs/actions";
import { verifySchema } from "@/lib/schemas";

export async function POST(request: Request) {
  try {
    const user = await requireUser();
    await enforceRateLimit(`verify:${user.id}`, 20, 60 * 60 * 1000);
    const status = integrationStatus();
    if (!status.verification.configured) {
      throw new ApiError(
        503,
        "Email verification is not configured. Set EMAIL_VERIFICATION_PROVIDER to instantly, zerobounce, or neverbounce and provide EMAIL_VERIFICATION_API_KEY. No test emails are sent, and nothing was marked verified.",
      );
    }
    const input = verifySchema.parse(await readJson(request));

    let emailIds: string[];
    if (input.scope === "PENDING") {
      const rows = await prisma.emailContact.findMany({
        where: pendingVerificationWhere,
        select: { id: true },
        orderBy: { discoveredAt: "desc" },
        ...(input.limit ? { take: input.limit } : {}),
      });
      emailIds = rows.map((row) => row.id);
    } else {
      const requested = input.emailIds ?? [];
      const emails = await prisma.emailContact.findMany({
        where: { id: { in: requested } },
        select: { id: true },
      });
      emailIds = emails.map((email) => email.id);
    }

    if (emailIds.length === 0) throw new ApiError(404, "No email contacts were found");

    const job = await prisma.processingJob.create({
      data: {
        type: "VERIFY_EMAILS",
        name: `Verify ${emailIds.length} email${emailIds.length === 1 ? "" : "s"}`,
        userId: user.id,
        payload: { emailIds },
        totalRecords: emailIds.length,
      },
    });
    await queueJob(job.id);
    await audit(user.id, "email.verify", "processingJob", job.id, {
      count: emailIds.length,
      scope: input.scope ?? "SELECTED",
      limit: input.limit ?? null,
    });
    return NextResponse.json({ job }, { status: 202 });
  } catch (error) {
    return jsonError(error);
  }
}
