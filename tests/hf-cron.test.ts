import { describe, expect, it } from "vitest";
import { HF_INGEST_DEFAULT_CRON, hfIngestCron } from "@/lib/hf/cron";

describe("hf ingest cron", () => {
  it("runs every hour by default", () => {
    expect(HF_INGEST_DEFAULT_CRON).toBe("0 * * * *");
    expect(hfIngestCron(undefined)).toBe("0 * * * *");
  });

  it("treats a blank value as the default, not as off", () => {
    expect(hfIngestCron("")).toBe(HF_INGEST_DEFAULT_CRON);
    expect(hfIngestCron("   ")).toBe(HF_INGEST_DEFAULT_CRON);
  });

  it("accepts an explicit cron", () => {
    expect(hfIngestCron("*/30 * * * *")).toBe("*/30 * * * *");
    expect(hfIngestCron("0 2 * * *")).toBe("0 2 * * *");
    expect(hfIngestCron(" 0 */6 * * * ")).toBe("0 */6 * * *");
  });

  it("turns the sweep off on every documented spelling", () => {
    for (const value of ["off", "OFF", "false", "none", "disabled"]) {
      expect(hfIngestCron(value)).toBeNull();
    }
  });

  it("only treats a bare word as a switch, never a full expression", () => {
    // Anchored at both ends: a cron that merely contains "off" stays a cron.
    expect(hfIngestCron("0 0 * * off")).toBe("0 0 * * off");
  });
});
