import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { summarizeCompanyCsv } from "../lib/company-leads/summarize";

describe("summarizeCompanyCsv", () => {
  it("counts data rows and keeps the company columns used in the preview", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "company-csv-"));
    const file = path.join(dir, "leads.csv");
    await writeFile(
      file,
      [
        "BUSINESS NAME,EMAIL,WEB ADDRESS,SIC NAME1,NUMBER OF EMPLOYEES,SALES VOLUME,MAILING STATE",
        'Manpower,james.katte@na.manpower.com,MANPOWER.COM,EMPLOYMENT,"30,000","$16,038,700,000",WI',
        "No Mail,,,,,,"
      ].join("\n"),
      "utf8",
    );
    const summary = await summarizeCompanyCsv(file);
    expect(summary.hasEmailColumn).toBe(true);
    expect(summary.rowCount).toBe(2);
    expect(summary.preview[0]).toEqual([
      "Manpower",
      "james.katte@na.manpower.com",
      "MANPOWER.COM",
      "EMPLOYMENT",
      "30,000",
      "$16,038,700,000",
      "WI",
    ]);
  });
});
