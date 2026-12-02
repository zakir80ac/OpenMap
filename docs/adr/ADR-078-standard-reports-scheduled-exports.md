# ADR-078 — Standard reports and scheduled exports

Status: Accepted · Date: 2026-12-02 · Tracker: REQ-UI-021

## Context

REQ-UI-021 asks for the standard reports an estate owner expects from a CMDB, downloadable and delivered on a
schedule. Superset (REQ-UI-017, ADR-076) is the place for ad-hoc analysis and dashboards, but it is a separate
service, its reports need its own alerting worker and SMTP, and its tables are the ClickHouse projections, not the
stores of record. An auditor's warranty list or a monthly hardware inventory must come from Postgres as the API sees
it, honour tenant scope, and work in the air-gapped profile with no outbound mail.

There is no cron library in the component table, and the notification channels (ADR-065) already deliver outbox events
to email, Slack, Teams, PagerDuty and webhooks. The SMTP sender has no attachment support.

## Decision

- **A fixed catalogue in the contracts.** `packages/contracts/src/reports.ts` defines eight reports (`REPORT_IDS`): CI
  inventory, hardware inventory, warranties expiring, end of support, stale CIs, incidents, software installs, rack
  capacity. Each has typed columns (`text`, `number`, `date`, `datetime`) and, where it has a window, a days parameter
  with a default and bounds (`reportDays` clamps). The column keys are the CSV/XLSX header, so a file is stable across
  locales; the console translates the headings.
- **Computed from the stores of record.** `apps/api/src/reports/ReportsService.table` reads Postgres (`cis`,
  `asset_records`, incidents) and the DCIM service's racks, scoped to the caller's tenant. A preview returns the first
  `REPORTS.previewRows` rows and the total; the download carries every row.
- **Files.** CSV (UTF-8 with a BOM so Excel opens Arabic correctly, CRLF, `csvField` quoting) and XLSX (ExcelJS, one
  sheet). Downloads are console routes beside `/export`, not REST v1: `GET /reports/:reportId/export?format&days` and
  `GET /reports/runs/:runId/file`, analyst and above.
- **Schedules without cron.** A schedule is a cadence (daily, weekly on a weekday, monthly on day 1–28) at an hour UTC;
  the pure `nextReportRun` computes the next run strictly after a time. The API's loop (`REPORTS_SCHEDULE_INTERVAL_MS`,
  0 turns it off) claims due schedules with a conditional `updateMany` on `nextRunAt`, so two API replicas never run
  the same schedule twice. Operators save, pause, delete and run a schedule now.
- **Delivery by link.** Each run is stored under `REPORTS_DIR/<tenant>/<run>.<format>` (a volume in compose), recorded
  in `report_runs`, and announced with the outbox event `openmap.report.exported` (title, report, schedule, run,
  format, status, rows or error, actor). Notification channels subscribed to `openmap.report.` deliver it with a link
  to `/reports`, where the file downloads. Nothing leaves the installation that the tenant did not configure.
- **Retention.** Stored exports older than `REPORTS.retentionDays` are pruned with their rows.
- **Observability.** `openmap_report_runs_total{report,trigger,status}`; report computation runs in a telemetry span;
  saves and deletes are audited (`reports.schedule.saved`, `reports.schedule.deleted`).

## Contracts

- GraphQL 1.49.0: enums `ReportColumnType`, `ReportFormat`, `ReportCadence`, `ReportRunStatus`, `ReportTrigger`; types
  `ReportColumn`, `ReportDays`, `ReportDefinition`, `ReportResult`, `ReportSchedule`, `ReportRun`; input
  `ReportScheduleInput`; queries `reportCatalogue`, `runReport`, `reportSchedules`, `reportRuns`; mutations
  `upsertReportSchedule`, `deleteReportSchedule`, `runReportSchedule`. Additive.
- Event 0.13.0: `openmap.report.exported`. Additive.
- Database: migration 0053 (`report_schedules`, `report_runs`).

## Consequences

- Reports are a fixed, tested catalogue; a new report is a contracts change with its own query and test, not a user
  query builder. Ad-hoc questions stay with Superset and the assistant, and DOQL-style queries with REQ-UI-022.
- A recipient needs console access to fetch the file. That is deliberate: report contents follow role and tenant
  scope, and an email attachment would bypass both.
- The stored files live on the API's volume; the Helm chart mounts a persistent volume for multi-replica installs.

## Alternatives considered

- **Superset alerts and reports.** Needs its Celery worker, a headless browser and SMTP, reads the projections rather
  than the stores of record, and cannot honour the console's roles per row. Rejected for the standard set.
- **A cron expression library.** Not in the component table and more than three cadences need; the cadence model
  covers the requirement and is trivially validated.
- **Attachments on the email sink.** Would put report data in mailboxes outside tenant scope and fail on large files.
