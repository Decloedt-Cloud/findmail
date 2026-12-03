import { prisma } from "@/lib/db";
import {
  describeJobItem,
  samplesFromPayload,
  type JobItemOutcomeView,
  type PayloadSample,
} from "@/lib/jobs/item-outcome";

export const JOB_ITEM_PAGE_SIZE = 25;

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
    const pageCount = Math.max(1, Math.ceil(itemTotal / JOB_ITEM_PAGE_SIZE));
    const safePage = Math.min(Math.max(1, page), pageCount);
    const items = await prisma.jobItem.findMany({
      where: { jobId },
      include: { creator: { select: { id: true, channelName: true } } },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      skip: (safePage - 1) * JOB_ITEM_PAGE_SIZE,
      take: JOB_ITEM_PAGE_SIZE,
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
      pageSize: JOB_ITEM_PAGE_SIZE,
      source: "items",
    };
  }

  const samples = samplesFromPayload(payload);
  const sampleTotal = samples.length;
  const pageCount = Math.max(1, Math.ceil(Math.max(sampleTotal, 1) / JOB_ITEM_PAGE_SIZE));
  const safePage = Math.min(Math.max(1, page), pageCount);
  const slice = samples.slice((safePage - 1) * JOB_ITEM_PAGE_SIZE, safePage * JOB_ITEM_PAGE_SIZE);
  return {
    outcomes: slice.map((sample, index) => ({
      id: `sample-${(safePage - 1) * JOB_ITEM_PAGE_SIZE + index}`,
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
    total: sampleTotal,
    page: safePage,
    pageSize: JOB_ITEM_PAGE_SIZE,
    source: "samples",
  };
}
