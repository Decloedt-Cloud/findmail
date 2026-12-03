"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { api } from "@/lib/client";
import type { CreatorRow } from "@/lib/types";
import { Badge, statusTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/feedback";

const PAGE_SIZE = 50;

export default function EmailFinderPage() {
  const router = useRouter();
  const [creators, setCreators] = useState<CreatorRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);

  async function load(nextPage: number) {
    setLoading(true);
    try {
      const result = await api<{ creators: CreatorRow[]; total?: number }>(
        `/api/creators?hasEmail=false&page=${nextPage}&pageSize=${PAGE_SIZE}`,
      );
      setCreators(result.creators);
      setTotal(typeof result.total === "number" ? result.total : result.creators.length);
      setPage(nextPage);
      setSelected([]);
    } catch {
      toast.error("We couldn't load creators without email.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load(1);
  }, []);

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Email finder</h1>
        <p className="max-w-3xl text-sm text-muted-foreground">
          Find public emails from channel descriptions and linked websites. This does not verify whether an inbox
          exists — use <strong>Verify emails</strong> for Instantly checks on addresses already stored.
        </p>
      </div>
      <Card>
        <CardHeader>
          <CardTitle>
            Creators without a stored email
            {!loading && total > 0 ? ` · ${total}` : ""}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {loading ? <p className="text-sm text-muted-foreground">Loading…</p> : null}
          {!loading && creators.length === 0 ? (
            <EmptyState title="Nothing waiting" body="Creators without a stored email will show up here after discovery or import." />
          ) : null}
          {!loading
            ? creators.map((creator) => (
                <label key={creator.id} className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2 text-sm">
                  <span className="flex items-center gap-3">
                    <input
                      type="checkbox"
                      checked={selected.includes(creator.id)}
                      onChange={(event) =>
                        setSelected((current) =>
                          event.target.checked ? [...current, creator.id] : current.filter((id) => id !== creator.id),
                        )
                      }
                    />
                    {creator.channelName}
                  </span>
                  <Badge tone={statusTone(creator.emailSearchStatus)}>{creator.emailSearchStatus.replaceAll("_", " ")}</Badge>
                </label>
              ))
            : null}
          <Button
            disabled={selected.length === 0}
            onClick={async () => {
              try {
                const result = await api<{ job: { id: string } }>("/api/creators/bulk-discover-email", {
                  method: "POST",
                  body: JSON.stringify({ creatorIds: selected }),
                });
                toast.success("Email discovery queued");
                router.push(`/jobs/${result.job.id}`);
              } catch (error) {
                toast.error(error instanceof Error ? error.message : "Could not start discovery");
              }
            }}
          >
            Find public emails
          </Button>
          {totalPages > 1 ? (
            <div className="flex items-center justify-between gap-2 pt-2">
              <Button type="button" size="sm" variant="outline" disabled={page <= 1 || loading} onClick={() => void load(page - 1)}>
                Previous
              </Button>
              <p className="text-xs text-muted-foreground">
                Page {page} / {totalPages}
              </p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={page >= totalPages || loading}
                onClick={() => void load(page + 1)}
              >
                Next
              </Button>
            </div>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}
