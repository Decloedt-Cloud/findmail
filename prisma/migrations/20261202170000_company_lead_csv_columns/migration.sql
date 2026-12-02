-- Columns present in the USA B2B CSV and previously dropped at import.
-- Nullable. Existing rows stay null until scripts/backfill-company-lead-columns.ts.

ALTER TABLE "company_leads" ADD COLUMN "fax" TEXT;
ALTER TABLE "company_leads" ADD COLUMN "locationType" TEXT;
ALTER TABLE "company_leads" ADD COLUMN "firmIndividual" TEXT;
ALTER TABLE "company_leads" ADD COLUMN "creditScore" TEXT;
ALTER TABLE "company_leads" ADD COLUMN "stockExchange" TEXT;
ALTER TABLE "company_leads" ADD COLUMN "stockTicker" TEXT;
ALTER TABLE "company_leads" ADD COLUMN "ncciCode" TEXT;
ALTER TABLE "company_leads" ADD COLUMN "wcCa" TEXT;
ALTER TABLE "company_leads" ADD COLUMN "wcDe" TEXT;
ALTER TABLE "company_leads" ADD COLUMN "wcPa" TEXT;
ALTER TABLE "company_leads" ADD COLUMN "wcMi" TEXT;
ALTER TABLE "company_leads" ADD COLUMN "wcNj" TEXT;
ALTER TABLE "company_leads" ADD COLUMN "wcNy" TEXT;
ALTER TABLE "company_leads" ADD COLUMN "wcTx" TEXT;
ALTER TABLE "company_leads" ADD COLUMN "isoCgl" TEXT;
