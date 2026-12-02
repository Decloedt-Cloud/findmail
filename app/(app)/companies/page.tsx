"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { api } from "@/lib/client";
import { formatNumber } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { EmptyState, Skeleton } from "@/components/ui/feedback";
import { Input } from "@/components/ui/input";

type CompanyRow = {
  id: string;
  businessName: string;
  domain: string | null;
  email: string;
  firstName: string | null;
  lastName: string | null;
  title: string | null;
  sicName: string | null;
  mailingCity: string | null;
  mailingState: string | null;
  employeeCount: string | null;
  salesVolume: string | null;
  employeeBand: string | null;
  revenueBand: string | null;
  companyType: string | null;
  fax: string | null;
  locationType: string | null;
  stockTicker: string | null;
  creditScore: string | null;
};

const PAGE_SIZE = 25;

export default function CompaniesPage() {
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [rows, setRows] = useState<CompanyRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
    if (query) params.set("q", query);
    api<{ total: number; companies: CompanyRow[] }>(`/api/companies?${params}`)
      .then((result) => {
        if (cancelled) return;
        setTotal(result.total);
        setRows(result.companies);
        setError(null);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setError(reason instanceof Error ? reason.message : "Could not load companies");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [page, query]);

  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Companies</h1>
          <p className="text-sm text-muted-foreground">{loading ? "Loading contacts" : `${formatNumber(total)} contacts`}</p>
        </div>
        <form
          className="flex w-full max-w-md gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            setPage(1);
            setQuery(q.trim());
          }}
        >
          <Input value={q} onChange={(event) => setQ(event.target.value)} placeholder="Name, email, domain, or industry" />
          <Button type="submit">Search</Button>
        </form>
      </div>
      {loading ? <Skeleton className="h-64" /> : error ? <EmptyState title="Companies are unavailable" body={error} /> : rows.length === 0 ? (
        <EmptyState
          title={query ? "No companies match this search" : "No companies yet"}
          body={query ? "Try another name, email, domain, or industry." : "Import a company CSV to fill this list."}
          action={query ? undefined : <Link className="text-sm font-medium underline" href="/import">Import CSV</Link>}
        />
      ) : (
        <div className="overflow-x-auto rounded-xl border bg-card">
          <table className="w-full text-left text-sm">
            <thead className="border-b text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">Company</th>
                <th className="px-3 py-2 font-medium">Contact</th>
                <th className="px-3 py-2 font-medium">Industry</th>
                <th className="px-3 py-2 font-medium">Place</th>
                <th className="px-3 py-2 font-medium">Size</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const person = [row.firstName, row.lastName].filter(Boolean).join(" ");
                const place = [row.mailingCity, row.mailingState].filter(Boolean).join(", ");
                const profile = [row.locationType, row.companyType, row.stockTicker ? `Ticker ${row.stockTicker}` : null, row.creditScore ? `Credit ${row.creditScore}` : null].filter(Boolean).join(" · ");
                return (
                  <tr key={row.id} className="border-t align-top">
                    <td className="px-3 py-3">
                      <div className="font-medium">{row.businessName}</div>
                      <div className="text-muted-foreground">{row.domain || "No website"}</div>
                      {profile ? <div className="text-muted-foreground">{profile}</div> : null}
                    </td>
                    <td className="px-3 py-3">
                      <div>{row.email}</div>
                      <div className="text-muted-foreground">{[person, row.title].filter(Boolean).join(" · ") || "No name"}</div>
                      {row.fax ? <div className="text-muted-foreground">Fax {row.fax}</div> : null}
                    </td>
                    <td className="px-3 py-3">{row.sicName || "—"}</td>
                    <td className="px-3 py-3">{place || "—"}</td>
                    <td className="px-3 py-3">
                      <div>{row.employeeBand || "Size unknown"}{row.employeeCount ? ` · ${row.employeeCount}` : ""}</div>
                      <div className="text-muted-foreground">{row.revenueBand || "Revenue unknown"}{row.salesVolume ? ` · ${row.salesVolume}` : ""}</div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {total > PAGE_SIZE ? (
        <div className="flex items-center justify-between text-sm">
          <span className="text-muted-foreground">Page {page} of {pageCount}</span>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((current) => current - 1)}>Previous</Button>
            <Button variant="outline" size="sm" disabled={page >= pageCount} onClick={() => setPage((current) => current + 1)}>Next</Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
