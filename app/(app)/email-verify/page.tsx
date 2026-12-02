"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { api } from "@/lib/client";
import { emailStatusLabel } from "@/lib/email/status";
import { Badge, statusTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/feedback";

type PendingEmail = {
  id: string;
  emailAddress: string;
  normalizedEmail: string;
  verificationStatus: string;
  creator: { id: string; channelName: string; channelUrl: string; country: string | null };
};

const PAGE_SIZE = 50;
const BATCH_OPTIONS = [25, 50, 100, 200, 500] as const;

export default function EmailVerifyPage() {
  const router = useRouter();
  const [emails, setEmails] = useState<PendingEmail[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<string[]>([]);
  const [batchSize, setBatchSize] = useState<(typeof BATCH_OPTIONS)[number]>(50);
  const [provider, setProvider] = useState("none");
  const [configured, setConfigured] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (nextPage: number) => {
    setLoading(true);
    try {
      const [list, settings] = await Promise.all([
        api<{ emails: PendingEmail[]; total: number; page: number }>(
          `/api/emails?pending=1&page=${nextPage}&pageSize=${PAGE_SIZE}`,
        ),
        api<{ integrations: { verification: { provider: string; configured: boolean } } }>("/api/settings"),
      ]);
      setEmails(list.emails);
      setTotal(list.total);
      setPage(list.page);
      setSelected([]);
      setProvider(settings.integrations.verification.provider);
      setConfigured(settings.integrations.verification.configured);
    } catch {
      toast.error("We couldn't load the verification queue.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(1);
  }, [load]);

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const allOnPageSelected = emails.length > 0 && emails.every((email) => selected.includes(email.id));
  const batchCount = Math.min(batchSize, total);

  async function startVerify(body: { emailIds: string[] } | { scope: "PENDING"; limit?: number }) {
    if (busy) return;
    setBusy(true);
    try {
      const result = await api<{ job: { id: string } }>("/api/emails/verify", {
        method: "POST",
        body: JSON.stringify(body),
      });
      toast.success("Verification queued");
      router.push(`/jobs/${result.job.id}`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Verification is not available");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Verify emails</h1>
        <p className="max-w-3xl text-sm text-muted-foreground">
          Check emails already found in the catalog with Instantly. This does not search for new addresses.
          Once Instantly has checked an email, it leaves this queue.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Provider</CardTitle>
        </CardHeader>
        <CardContent className="space-y-1 text-sm">
          {configured ? (
            <p>
              Configured provider: <strong>{provider}</strong>. Each check uses Instantly Data Credits.
            </p>
          ) : (
            <p>
              No verification provider is configured. Set <code>EMAIL_VERIFICATION_PROVIDER=instantly</code> in
              Settings / env.
            </p>
          )}
          <p className="text-muted-foreground">
            Use a batch to spend a fixed number of credits, or verify the whole queue in one job.
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="space-y-3">
          <div className="flex flex-row flex-wrap items-center justify-between gap-3">
            <CardTitle>
              Waiting for verification
              {!loading ? ` · ${total}` : ""}
            </CardTitle>
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                Batch
                <select
                  className="h-8 rounded-md border border-border bg-card px-2 text-xs text-foreground"
                  value={batchSize}
                  disabled={busy || loading || total === 0}
                  onChange={(event) => setBatchSize(Number(event.target.value) as (typeof BATCH_OPTIONS)[number])}
                >
                  {BATCH_OPTIONS.map((size) => (
                    <option key={size} value={size}>
                      {size}
                    </option>
                  ))}
                </select>
              </label>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!configured || total === 0 || busy}
                onClick={() => void startVerify({ scope: "PENDING", limit: batchCount })}
              >
                {busy ? "Starting…" : `Verify next ${batchCount}`}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={!configured || total === 0 || busy}
                onClick={() => void startVerify({ scope: "PENDING" })}
              >
                {busy ? "Starting…" : `Verify all (${total})`}
              </Button>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={emails.length === 0 || loading || busy}
              onClick={() => {
                if (allOnPageSelected) {
                  setSelected((current) => current.filter((id) => !emails.some((email) => email.id === id)));
                  return;
                }
                setSelected((current) => [...new Set([...current, ...emails.map((email) => email.id)])]);
              }}
            >
              {allOnPageSelected ? "Clear page" : "Select page"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!configured || selected.length === 0 || busy}
              onClick={() => void startVerify({ emailIds: selected })}
            >
              {busy ? "Starting…" : `Verify selected (${selected.length})`}
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {loading ? <p className="text-sm text-muted-foreground">Loading…</p> : null}
          {!loading && emails.length === 0 ? (
            <EmptyState
              title="Nothing waiting"
              body="All stored emails have already been checked, or none have been found yet. Use Email Finder to discover public addresses first."
            />
          ) : null}
          {!loading
            ? emails.map((email) => (
                <label key={email.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2 text-sm">
                  <span className="flex min-w-0 items-center gap-3">
                    <input
                      type="checkbox"
                      checked={selected.includes(email.id)}
                      onChange={(event) =>
                        setSelected((current) =>
                          event.target.checked ? [...current, email.id] : current.filter((id) => id !== email.id),
                        )
                      }
                    />
                    <span className="min-w-0">
                      <span className="block truncate font-medium">{email.emailAddress}</span>
                      <Link href={`/creators/${email.creator.id}`} className="text-xs text-muted-foreground underline-offset-4 hover:underline">
                        {email.creator.channelName}
                      </Link>
                    </span>
                  </span>
                  <Badge tone={statusTone(email.verificationStatus)}>{emailStatusLabel(email.verificationStatus)}</Badge>
                </label>
              ))
            : null}

          {totalPages > 1 ? (
            <div className="flex items-center justify-between gap-2 pt-2">
              <Button type="button" size="sm" variant="outline" disabled={page <= 1 || loading || busy} onClick={() => void load(page - 1)}>
                Previous
              </Button>
              <p className="text-xs text-muted-foreground">
                Page {page} / {totalPages}
              </p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={page >= totalPages || loading || busy}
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
