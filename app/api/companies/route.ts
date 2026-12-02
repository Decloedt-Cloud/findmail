import { NextResponse } from "next/server";
import { z } from "zod";
import { jsonError, requireUser } from "@/lib/api";
import { listCompanyLeads } from "@/lib/company-leads/list";

const companyListQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export async function GET(request: Request) {
  try {
    await requireUser();
    const url = new URL(request.url);
    const input = companyListQuerySchema.parse({
      q: url.searchParams.get("q") ?? undefined,
      page: url.searchParams.get("page") ?? undefined,
      pageSize: url.searchParams.get("pageSize") ?? undefined,
    });
    const result = await listCompanyLeads(input.q, input.page, input.pageSize);
    return NextResponse.json(result);
  } catch (error) {
    return jsonError(error);
  }
}
