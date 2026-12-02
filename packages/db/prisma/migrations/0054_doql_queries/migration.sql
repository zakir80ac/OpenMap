-- REQ-UI-022 (ADR-079) — DOQL queries saved by name for a tenant.
CREATE TABLE "doql_queries" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "sql" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "updatedBy" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "doql_queries_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "doql_queries_tenantId_name_key" ON "doql_queries"("tenantId", "name");

ALTER TABLE "doql_queries" ADD CONSTRAINT "doql_queries_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
