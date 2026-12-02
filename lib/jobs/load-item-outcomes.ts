import { prisma } from "@/lib/db";
import {
  describeJobItem,
  samplesFromPayload,
  type JobItemOutcomeView,
  type PayloadSample,
} from "@/lib/jobs/item-outcome";

const PAGE_SIZE = 50;

export async function loadJobItemOutcomes(
  jobId: string,
  jobType: string,
  payload: unknown,
  page = 1,
): Promise<{
  outcomes: JobItemOutcomeView[];
  samples: PayloadSample[];
  total: number;
  page: number;
  pageSize: number;
  source: "items" | "samples";
}> {
  const itemTotal = await prisma.jobItem.count({ where: { jobId } });
  if (itemTotal > 0) {
    const safePage = Math.max(1, page);
    const items = await prisma.jobItem.findMany({
      where: { jobId },
      include: { creator: { select: { id: true, channelName: true } } },
      orderBy: { updatedAt: "desc" },
      skip: (safePage - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
    });

    let emailById = new Map<string, string>();
    if (jobType === "VERIFY_EMAILS") {
      const ids = items.map((item) => item.externalKey);
      const emails = await prisma.emailContact.findMany({
        where: { id: { in: ids } },
        select: { id: true, emailAddress: true },
      });
      emailById = new Map(emails.map((email) => [email.id, email.emailAddress]));
    }

    return {
      outcomes: items.map((item) =>
        describeJobItem(jobType, {
          ...item,
          emailAddress: emailById.get(item.externalKey) ?? null,
        }),
      ),
      samples: [],
      total: itemTotal,
      page: safePage,
      pageSize: PAGE_SIZE,
      source: "items",
    };
  }

  const samples = samplesFromPayload(payload);
  return {
    outcomes: samples.map((sample, index) => ({
      id: `sample-${index}`,
      subject: sample.subject,
      subjectHref: null,
      outcome: sample.outcome,
      reason: sample.reason,
      tone:
        sample.outcome.toLowerCase().includes("skip") || sample.outcome.toLowerCase().includes("unavailable")
          ? ("amber" as const)
          : sample.outcome.toLowerCase().includes("error")
            ? ("red" as const)
            : ("muted" as const),
      itemStatus: "COMPLETED",
    })),
    samples,
    total: samples.length,
    page: 1,
    pageSize: samples.length || PAGE_SIZE,
    source: "samples",
  };
}
