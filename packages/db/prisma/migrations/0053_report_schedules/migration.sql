-- REQ-UI-021 (ADR-078) — standard reports and scheduled exports: the schedules and every export's run and stored file.
CREATE TABLE "report_schedules" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "reportId" TEXT NOT NULL,
    "days" INTEGER,
    "format" TEXT NOT NULL,
    "cadence" TEXT NOT NULL,
    "hourUtc" INTEGER NOT NULL,
    "dayOfWeek" INTEGER,
    "dayOfMonth" INTEGER,
    "enabled" BOOLEAN NOT NULL,
    "nextRunAt" TIMESTAMPTZ(3) NOT NULL,
    "lastRunAt" TIMESTAMPTZ(3),
    "lastStatus" TEXT,
    "lastError" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "report_schedules_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "report_runs" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "scheduleId" UUID,
    "reportId" TEXT NOT NULL,
    "days" INTEGER,
    "format" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "rows" INTEGER,
    "bytes" INTEGER,
    "path" TEXT,
    "error" TEXT,
    "startedAt" TIMESTAMPTZ(3) NOT NULL,
    "finishedAt" TIMESTAMPTZ(3),
    "requestedBy" TEXT NOT NULL,

    CONSTRAINT "report_runs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "report_schedules_enabled_nextRunAt_idx" ON "report_schedules"("enabled", "nextRunAt");
CREATE INDEX "report_schedules_tenantId_idx" ON "report_schedules"("tenantId");
CREATE INDEX "report_runs_tenantId_startedAt_idx" ON "report_runs"("tenantId", "startedAt");
CREATE INDEX "report_runs_scheduleId_idx" ON "report_runs"("scheduleId");

ALTER TABLE "report_schedules" ADD CONSTRAINT "report_schedules_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "report_runs" ADD CONSTRAINT "report_runs_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "report_runs" ADD CONSTRAINT "report_runs_scheduleId_fkey" FOREIGN KEY ("scheduleId") REFERENCES "report_schedules"("id") ON DELETE SET NULL ON UPDATE CASCADE;
