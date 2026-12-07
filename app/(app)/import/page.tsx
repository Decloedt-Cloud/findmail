"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { CSV_FIELDS, type CsvField } from "@/lib/constants";
import { api } from "@/lib/client";
import { StagedImportsCard, type StagedCreatorPreview } from "@/components/import/staged-imports-card";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select } from "@/components/ui/input";

type CreatorPreview = StagedCreatorPreview;

type CompanyPreview = {
  kind: "companies";
  token: string;
  fileName: string;
  headers: string[];
  preview: string[][];
  rowCount: number;
};

type Preview = CreatorPreview | CompanyPreview;

const COPY = {
  creators: {
    intro:
      "Each row needs a channel id, channel URL, or video URL, and a valid email. Country and subscriber count are optional. A country name or 2-letter code is kept when it is recognized; anything else is left empty and does not block the row. Subscriber counts accept plain numbers and values such as 12.2K or 1.46M, with no minimum. Imported emails keep CSV provenance and are not marked verified. A channel that is missing its language, views, format, or recent videos is read from YouTube during the import.",
    upload: "CSV files up to 5 MB. The first rows are previewed before anything is saved.",
  },
  companies: {
    intro:
      "Accepted columns include business name, email, website, SIC, NAICS, employees, sales volume, and mailing address. Each row becomes a company contact. Rows without a usable email are skipped, and a company that is already stored is left as it is.",
    upload: "CSV files up to 300 MB. The first rows are previewed before anything is saved. A large file can take a moment to count.",
  },
} as const;

export default function ImportPage() {
  const router = useRouter();
  const [kind, setKind] = useState<keyof typeof COPY>("creators");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [mapping, setMapping] = useState<Record<string, CsvField>>({});
  const [strategy, setStrategy] = useState("SKIP");
  const [replaceExisting, setReplaceExisting] = useState(false);
  const [pending, setPending] = useState(false);
  const copy = COPY[kind];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Import CSV</h1>
        <p className="max-w-3xl text-sm text-muted-foreground">{copy.intro}</p>
      </div>
      <div className="flex gap-2">
        <Button
          type="button"
          variant={kind === "creators" ? "default" : "outline"}
          onClick={() => {
            setKind("creators");
            setPreview(null);
          }}
        >
          Creators
        </Button>
        <Button
          type="button"
          variant={kind === "companies" ? "default" : "outline"}
          onClick={() => {
            setKind("companies");
            setPreview(null);
          }}
        >
          Companies
        </Button>
      </div>
      {kind === "creators" ? (
        <StagedImportsCard
          pending={pending}
          onPendingChange={setPending}
          onPreview={(result) => {
            setPreview(result);
            setMapping(result.mapping);
          }}
        />
      ) : null}
      <Card>
        <CardHeader>
          <CardTitle>{kind === "creators" ? "Or upload a file" : "1. Upload"}</CardTitle>
          <CardDescription>{copy.upload}</CardDescription>
        </CardHeader>
        <CardContent>
          <form
            key={kind}
            className="flex flex-wrap items-center gap-3"
            onSubmit={async (event) => {
              event.preventDefault();
              const form = new FormData(event.currentTarget);
              form.set("kind", kind);
              setPending(true);
              try {
                const result = await api<Preview>("/api/imports/preview", { method: "POST", body: form });
                setPreview(result);
                if (result.kind !== "companies") setMapping(result.mapping);
                toast.success(`Previewing ${result.rowCount.toLocaleString()} rows`);
              } catch (error) {
                toast.error(error instanceof Error ? error.message : "Upload failed");
              } finally {
                setPending(false);
              }
            }}
          >
            <input name="file" type="file" accept=".csv,text/csv" required className="text-sm" />
            <Button type="submit" disabled={pending}>{pending ? "Checking..." : "Preview"}</Button>
          </form>
        </CardContent>
      </Card>
      {preview && preview.kind !== "companies" ? (
        <Card>
          <CardHeader>
            <CardTitle>2. Map columns</CardTitle>
            <CardDescription>{preview.fileName} · {preview.rowCount.toLocaleString()} data rows</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr>
                    {preview.headers.map((header, index) => (
                      <th key={`${header}-${index}`} className="px-2 py-2">
                        <div className="mb-2 font-medium">{header || `Column ${index + 1}`}</div>
                        <Select
                          value={mapping[String(index)] || "ignore"}
                          onChange={(event) => setMapping((current) => ({ ...current, [String(index)]: event.target.value as CsvField }))}
                        >
                          {CSV_FIELDS.map((field) => <option key={field} value={field}>{field}</option>)}
                        </Select>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {preview.preview.slice(1).map((row, rowIndex) => (
                    <tr key={rowIndex} className="border-t">
                      {preview.headers.map((_, cellIndex) => <td key={cellIndex} className="px-2 py-2">{row[cellIndex]}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <label className="block max-w-sm space-y-2 text-sm">
              If the channel already exists
              <Select value={strategy} onChange={(event) => setStrategy(event.target.value)}>
                <option value="SKIP">Skip existing records</option>
                <option value="UPDATE">Update existing records</option>
                <option value="MERGE">Fill only empty fields</option>
              </Select>
            </label>
            <Button
              onClick={async () => {
                setPending(true);
                try {
                  const result = await api<{ processingJobId: string }>("/api/imports", {
                    method: "POST",
                    body: JSON.stringify({ token: preview.token, mapping, duplicateStrategy: strategy }),
                  });
                  toast.success("Import queued");
                  router.push(`/jobs/${result.processingJobId}`);
                } catch (error) {
                  toast.error(error instanceof Error ? error.message : "Import failed");
                } finally {
                  setPending(false);
                }
              }}
            >
              Start import
            </Button>
          </CardContent>
        </Card>
      ) : null}
      {preview?.kind === "companies" ? (
        <Card>
          <CardHeader>
            <CardTitle>2. Review companies</CardTitle>
            <CardDescription>{preview.fileName} · {preview.rowCount.toLocaleString()} data rows</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr>
                    {preview.headers.map((header) => (
                      <th key={header} className="px-2 py-2 font-medium">{header}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {preview.preview.map((row, rowIndex) => (
                    <tr key={rowIndex} className="border-t">
                      {row.map((cell, cellIndex) => <td key={cellIndex} className="px-2 py-2">{cell}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={replaceExisting} onChange={(event) => setReplaceExisting(event.target.checked)} />
              Replace the companies already imported
            </label>
            <Button
              disabled={pending}
              onClick={async () => {
                setPending(true);
                try {
                  const result = await api<{ processingJobId: string }>("/api/imports/companies", {
                    method: "POST",
                    body: JSON.stringify({ token: preview.token, replaceExisting }),
                  });
                  toast.success("Import queued");
                  router.push(`/jobs/${result.processingJobId}`);
                } catch (error) {
                  toast.error(error instanceof Error ? error.message : "Import failed");
                } finally {
                  setPending(false);
                }
              }}
            >
              Start import
            </Button>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}
