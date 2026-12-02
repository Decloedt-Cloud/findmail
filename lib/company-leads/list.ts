import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";

const BANDS = ["MICRO", "MID", "MACRO", "MEGA"] as const;

function bandLabel(value: number | null) {
  if (value == null || value < 0 || value >= BANDS.length) return null;
  return BANDS[value] ?? null;
}

export async function listCompanyLeads(q: string | undefined, page: number, pageSize: number) {
  const term = q?.trim();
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
    prisma.companyLead.count({ where }),
    prisma.companyLead.findMany({
      where,
      orderBy: [{ businessName: "asc" }, { email: "asc" }],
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
