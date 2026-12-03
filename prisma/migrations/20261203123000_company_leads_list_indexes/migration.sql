-- Faster Companies list ORDER BY businessName, and ILIKE search on common fields.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS "company_leads_businessName_id_idx"
  ON "company_leads" ("businessName", "id");

CREATE INDEX IF NOT EXISTS "company_leads_businessName_trgm_idx"
  ON "company_leads" USING gin ("businessName" gin_trgm_ops);

CREATE INDEX IF NOT EXISTS "company_leads_email_trgm_idx"
  ON "company_leads" USING gin ("email" gin_trgm_ops);

CREATE INDEX IF NOT EXISTS "company_leads_domain_trgm_idx"
  ON "company_leads" USING gin ("domain" gin_trgm_ops);
