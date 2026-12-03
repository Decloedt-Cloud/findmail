import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { ttlDeletePrefix, ttlGet, ttlSet } from "@/lib/ttl-cache";

const BANDS = ["MICRO", "MID", "MACRO", "MEGA"] as const;
const COUNT_TTL_MS = 120_000;
const COUNT_PREFIX = "company-leads:count:";

function bandLabel(value: number | null) {
  if (value == null || value < 0 || value >= BANDS.length) return null;
  return BANDS[value] ?? null;
}

function countCacheKey(term: string) {
  return `${COUNT_PREFIX}${term || "*"}`;
}

/** Drop cached company totals after import / replace. */
export function invalidateCompanyLeadListCache() {
  ttlDeletePrefix(COUNT_PREFIX);
  ttlDeletePrefix("analytics:");
}

async function companyLeadCount(where: Prisma.CompanyLeadWhereInput, term: string) {
  const key = countCacheKey(term);
  const cached = ttlGet<number>(key);
  if (cached != null) return cached;
  const total = await prisma.companyLead.count({ where });
  ttlSet(key, total, COUNT_TTL_MS);
  return total;
}

export async function listCompanyLeads(q: string | undefined, page: number, pageSize: number) {
  const term = q?.trim() ?? "";
  const where: Prisma.CompanyLeadWhereInput = term
    ? {
        OR: [
          { businessName: { contains: term, mode: "insensitive" } },
          { email: { contains: term, mode: "insensitive" } },
          { domain: { contains: term, mode: "insensitive" } },
          { sicName: { contains: term, mode: "insensitive" } },
        ],
      }
    : {};
  const [total, rows] = await Promise.all([
    companyLeadCount(where, term),
    prisma.companyLead.findMany({
      where,
      // `id` keeps the order stable without sorting on `email` (unindexed for ORDER BY).
      orderBy: [{ businessName: "asc" }, { id: "asc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true,
        businessName: true,
        domain: true,
        email: true,
        firstName: true,
        lastName: true,
        title: true,
        sicName: true,
        mailingCity: true,
        mailingState: true,
        employeeCount: true,
        salesVolume: true,
        employeeBand: true,
        revenueBand: true,
        companyType: true,
        fax: true,
        locationType: true,
        stockTicker: true,
        creditScore: true,
      },
    }),
  ]);
  return {
    total,
    page,
    pageSize,
    companies: rows.map((row) => ({
      ...row,
      employeeBand: bandLabel(row.employeeBand),
      revenueBand: bandLabel(row.revenueBand),
    })),
  };
}
