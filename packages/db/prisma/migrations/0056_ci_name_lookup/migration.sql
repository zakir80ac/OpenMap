-- REQ-AI-007 (ADR-082) — case-insensitive CI name lookups for the assistant: the names a question mentions (a service
-- called "Mobile Banking", typed in any case) are found among the current CIs of the tenant without a table scan.
CREATE INDEX "cis_tenant_lower_name_idx" ON "cis" ("tenantId", lower("name")) WHERE "validTo" IS NULL;
CREATE INDEX "cis_tenant_lower_display_name_idx" ON "cis" ("tenantId", lower("displayName")) WHERE "validTo" IS NULL;
