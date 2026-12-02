import { describe, expect, it } from "vitest";
import { normalizeCompanyLeadRow } from "@/lib/company-leads/normalize";

describe("normalizeCompanyLeadRow — remaining CSV columns", () => {
  it("keeps location, listing, credit, fax, and workers-comp codes", () => {
    const row = normalizeCompanyLeadRow({
      "BUSINESS NAME": "Manpower Inc",
      EMAIL: "james.katte@na.manpower.com",
      FAX: "414-961-6027",
      "LOCATION TYPE": "HEADQUARTERS",
      "FIRM INDIVIDUAL": "BUSINESS/FIRM",
      "CREDIT SCORE CODE": "A+",
      "STOCK EXCHANGE": "NEW YORK",
      "STOCK TICKER SYMBOL": "MAN",
      NCCI: "8810",
      "CA WC": "8810",
      "DE WC": "544",
      "PA WC": "520",
      "MI WC": "8810",
      "NJ WC": "8810",
      "NY WC": "8810",
      "TX WC": "8810",
      "ISO CGL": "47367",
    });
    expect(row).toMatchObject({
      fax: "414-961-6027",
      locationType: "HEADQUARTERS",
      firmIndividual: "BUSINESS/FIRM",
      creditScore: "A+",
      stockExchange: "NEW YORK",
      stockTicker: "MAN",
      ncciCode: "8810",
      wcCa: "8810",
      wcDe: "544",
      wcPa: "520",
      wcMi: "8810",
      wcNj: "8810",
      wcNy: "8810",
      wcTx: "8810",
      isoCgl: "47367",
    });
  });
});
