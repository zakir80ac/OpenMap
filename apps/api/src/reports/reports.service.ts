// REQ-UI-021 (ADR-078) — standard reports and scheduled exports.
// - A report is computed from the stores of record into a table (`ReportTable`): CI inventory by layer, type and
//   lifecycle; hardware inventory; warranties ending within N days; hardware reaching end of support; CIs not seen
//   for N days; incidents of the last N days; installed software; rack capacity.
// - The table is previewed (its first REPORTS.previewRows rows), downloaded as CSV or XLSX, or written to a stored
//   export under REPORTS_DIR by a schedule (daily, weekly or monthly at an hour UTC) or a run by hand.
// - A stored export is a `report_runs` row and announced as `openmap.report.exported` through the outbox, so the
//   tenant's notification channels subscribed to it carry a link (the file never travels in a message).
// - Due schedules are claimed one by one (the next run moves first, so two API replicas never run the same one);
//   exports older than REPORTS.retentionDays are removed with their file.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Inject, Injectable, Logger, NotFoundException, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { REPORTS, TIME } from '@openmap/constants';
import {
  REPORT_DEFINITIONS,
  nextReportRun,
  reportCsv,
  reportDays,
  type ReportFormat,
  type ReportId,
  type ReportScheduleInput,
  type ReportTable,
  type ReportTrigger,
  type ReportValue,
} from '@openmap/contracts';
import { Prisma } from '@openmap/db';
import { withSpan } from '@openmap/telemetry';
import ExcelJS from 'exceljs';
import { ENV, type Env } from '../config/env.module.js';
import { PrismaService } from '../db/prisma.service.js';
import { DcimService } from '../dcim/dcim.service.js';
import { TRACER_NAME } from '../metrics/graphql-metrics.hook.js';
import { MetricsService } from '../metrics/metrics.service.js';
import { OutboxService } from '../outbox/outbox.service.js';

/** CI types the hardware inventory lists: the physical estate a register of equipment would count. */
const HARDWARE_TYPES = ['host', 'chassis', 'blade', 'network_device', 'storage_array', 'load_balancer', 'fc_switch', 'pdu', 'ups', 'cooling_unit'] as const;
/** The byte-order mark a CSV starts with, so Excel reads it as UTF-8. */
const BOM = String.fromCharCode(0xfeff);
const MS_PER_DAY = TIME.msPerDay;
const MS_PER_MINUTE = TIME.secondsPerMinute * TIME.msPerSecond;

export const REPORT_CONTENT_TYPE: Record<ReportFormat, string> = {
  csv: 'text/csv; charset=utf-8',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

export interface ReportScheduleView {
  id: string;
  reportId: string;
  days: number | null;
  format: ReportFormat;
  cadence: string;
  hourUtc: number;
  dayOfWeek: number | null;
  dayOfMonth: number | null;
  enabled: boolean;
  nextRunAt: string;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  createdBy: string;
}

export interface ReportRunView {
  id: string;
  scheduleId: string | null;
  reportId: string;
  days: number | null;
  format: ReportFormat;
  trigger: ReportTrigger;
  status: string;
  rows: number | null;
  bytes: number | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
  requestedBy: string;
  downloadPath: string | null;
}

type ScheduleRow = Prisma.ReportScheduleGetPayload<object>;
type RunRow = Prisma.ReportRunGetPayload<object>;

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());
const day = (d: Date): string => d.toISOString().slice(0, TIME.isoDateLength);

function scheduleView(s: ScheduleRow): ReportScheduleView {
  return {
    id: s.id,
    reportId: s.reportId,
    days: s.days,
    format: s.format as ReportFormat,
    cadence: s.cadence,
    hourUtc: s.hourUtc,
    dayOfWeek: s.dayOfWeek,
    dayOfMonth: s.dayOfMonth,
    enabled: s.enabled,
    nextRunAt: s.nextRunAt.toISOString(),
    lastRunAt: iso(s.lastRunAt),
    lastStatus: s.lastStatus,
    lastError: s.lastError,
    createdBy: s.createdBy,
  };
}

/** The API path that downloads a stored export (the console prefixes the API origin and sends the bearer token). */
export function runDownloadPath(runId: string): string {
  return '/reports/runs/' + runId + '/file';
}

function runView(r: RunRow): ReportRunView {
  return {
    id: r.id,
    scheduleId: r.scheduleId,
    reportId: r.reportId,
    days: r.days,
    format: r.format as ReportFormat,
    trigger: r.trigger as ReportTrigger,
    status: r.status,
    rows: r.rows,
    bytes: r.bytes,
    error: r.error,
    startedAt: r.startedAt.toISOString(),
    finishedAt: iso(r.finishedAt),
    requestedBy: r.requestedBy,
    downloadPath: r.status === 'succeeded' && r.path !== null ? runDownloadPath(r.id) : null,
  };
}

@Injectable()
export class ReportsService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ReportsService.name);
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly dcim: DcimService,
    private readonly outbox: OutboxService,
    private readonly metrics: MetricsService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  onApplicationBootstrap(): void {
    const every = this.env.REPORTS_SCHEDULE_INTERVAL_MS;
    if (every === 0) return;
    this.timer = setInterval(() => void this.tick(), every);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer !== null) clearInterval(this.timer);
  }

  /** One tick: run the due schedules (a tick still running when the next comes is not doubled), then prune. */
  async tick(now: Date = new Date()): Promise<number> {
    if (this.ticking) return 0;
    this.ticking = true;
    try {
      const ran = await this.runDue(now);
      await this.prune(now);
      return ran;
    } catch (err) {
      this.logger.warn('report schedules tick failed: ' + (err instanceof Error ? err.message : String(err)));
      return 0;
    } finally {
      this.ticking = false;
    }
  }

  // --- tables ---------------------------------------------------------------------------------------------------

  async table(tenantId: string, reportId: ReportId, requestedDays: number | null, now: Date = new Date()): Promise<ReportTable> {
    const days = reportDays(reportId, requestedDays);
    return withSpan(TRACER_NAME, 'reports.compute', { 'openmap.tenant': tenantId, 'report.id': reportId }, async () => ({
      reportId,
      days,
      generatedAt: now.toISOString(),
      columns: REPORT_DEFINITIONS[reportId].columns,
      rows: await this.rows(tenantId, reportId, days ?? 0, now),
    }));
  }

  private async rows(tenantId: string, reportId: ReportId, days: number, now: Date): Promise<ReportValue[][]> {
    const db = this.prisma.client;
    const horizon = new Date(now.getTime() + days * MS_PER_DAY);
    const since = new Date(now.getTime() - days * MS_PER_DAY);
    const daysLeft = (d: Date): number => Math.ceil((d.getTime() - now.getTime()) / MS_PER_DAY);
    switch (reportId) {
      case 'ci_inventory': {
        const rows = await db.$queryRaw<Array<{ layer: string; type: string; lifecycle: string; n: bigint }>>(Prisma.sql`
          SELECT layer::text AS layer, type::text AS type, lifecycle::text AS lifecycle, count(*) AS n FROM cis
          WHERE "tenantId" = ${tenantId}::uuid AND "validTo" IS NULL GROUP BY layer, type, lifecycle ORDER BY layer, type, lifecycle`);
        return rows.map((r) => [r.layer, r.type, r.lifecycle, Number(r.n)]);
      }
      case 'hardware_inventory': {
        const rows = await db.$queryRaw<Array<{ name: string; type: string; manufacturer: string | null; model: string | null; serial: string | null; lifecycle: string; seen: Date }>>(Prisma.sql`
          SELECT name, type::text AS type, attributes->>'manufacturer' AS manufacturer, attributes->>'model' AS model,
                 coalesce(identity->>'serialNumber', attributes->>'serialNumber') AS serial, lifecycle::text AS lifecycle, "observedAt" AS seen
          FROM cis WHERE "tenantId" = ${tenantId}::uuid AND "validTo" IS NULL AND type::text = ANY(${[...HARDWARE_TYPES]}::text[])
          ORDER BY type, name`);
        return rows.map((r) => [r.name, r.type, r.manufacturer, r.model, r.serial, r.lifecycle, r.seen.toISOString()]);
      }
      case 'warranty_expiring': {
        const rows = await db.$queryRaw<Array<{ tag: string; name: string | null; manufacturer: string | null; model: string | null; serial: string | null; ends: string }>>(Prisma.sql`
          SELECT a."assetTag" AS tag, c.name, a.manufacturer, a.model, a."serialNumber" AS serial, a.warranty->>'endsAt' AS ends
          FROM asset_records a LEFT JOIN cis c ON c.id = a."ciId"
          WHERE a."tenantId" = ${tenantId}::uuid AND a.warranty->>'endsAt' IS NOT NULL
            AND (a.warranty->>'endsAt')::date BETWEEN ${day(now)}::date AND ${day(horizon)}::date
          ORDER BY (a.warranty->>'endsAt')::date, a."assetTag"`);
        return rows.map((r) => [r.tag, r.name, r.manufacturer, r.model, r.serial, r.ends, daysLeft(new Date(r.ends))]);
      }
      case 'end_of_support': {
        const rows = await db.$queryRaw<Array<{ tag: string; name: string | null; manufacturer: string | null; model: string | null; eos: string }>>(Prisma.sql`
          SELECT a."assetTag" AS tag, c.name, a.manufacturer, a.model, a."endOfLife"->>'endOfSupport' AS eos
          FROM asset_records a LEFT JOIN cis c ON c.id = a."ciId"
          WHERE a."tenantId" = ${tenantId}::uuid AND a."endOfLife"->>'endOfSupport' IS NOT NULL
            AND (a."endOfLife"->>'endOfSupport')::date <= ${day(horizon)}::date
          ORDER BY (a."endOfLife"->>'endOfSupport')::date, a."assetTag"`);
        return rows.map((r) => [r.tag, r.name, r.manufacturer, r.model, r.eos, daysLeft(new Date(r.eos))]);
      }
      case 'stale_cis': {
        const rows = await db.$queryRaw<Array<{ name: string; type: string; layer: string; seen: Date }>>(Prisma.sql`
          SELECT name, type::text AS type, layer::text AS layer, "observedAt" AS seen FROM cis
          WHERE "tenantId" = ${tenantId}::uuid AND "validTo" IS NULL AND "observedAt" < ${since}
          ORDER BY "observedAt", name`);
        return rows.map((r) => [r.name, r.type, r.layer, r.seen.toISOString(), Math.floor((now.getTime() - r.seen.getTime()) / MS_PER_DAY)]);
      }
      case 'incidents': {
        const rows = await db.incident.findMany({ where: { tenantId, openedAt: { gte: since } }, orderBy: { openedAt: 'desc' } });
        return rows.map((r) => [
          r.title,
          r.severity,
          r.state,
          r.source,
          r.openedAt.toISOString(),
          iso(r.resolvedAt),
          Math.round(((r.resolvedAt ?? now).getTime() - r.openedAt.getTime()) / MS_PER_MINUTE),
          String(r.responseBreachedAt !== null || r.resolutionBreachedAt !== null),
        ]);
      }
      case 'software_installs': {
        const rows = await db.$queryRaw<Array<{ name: string | null; version: string | null; vendor: string | null; n: bigint }>>(Prisma.sql`
          SELECT s.name, s.version, s.vendor, count(*) AS n FROM (
            SELECT attributes->>'name' AS name, attributes->>'version' AS version, attributes->>'vendor' AS vendor
            FROM cis WHERE "tenantId" = ${tenantId}::uuid AND "validTo" IS NULL AND type = 'software_instance'
          ) s GROUP BY s.name, s.version, s.vendor ORDER BY n DESC, s.name, s.version`);
        return rows.map((r) => [r.name, r.version, r.vendor, Number(r.n)]);
      }
      case 'rack_capacity': {
        const racks = await this.dcim.racks(tenantId, null);
        return racks
          .map((r): ReportValue[] => [
            r.ci.name,
            r.room?.name ?? null,
            r.units,
            r.occupiedUnits,
            Math.max(0, r.units - r.occupiedUnits),
            r.powerFeeds.reduce((s, f) => s + f.ratedWatts, 0),
            r.powerFeeds.reduce((s, f) => s + f.currentWatts, 0),
          ])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
      }
    }
  }

  /** The table as a file: CSV (UTF-8 with a byte-order mark, so Excel reads it) or an XLSX workbook. */
  async file(table: ReportTable, format: ReportFormat): Promise<Buffer> {
    if (format === 'csv') return Buffer.from(BOM + reportCsv(table), 'utf8');
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet(REPORTS.xlsxSheetName);
    sheet.addRow(table.columns.map((c) => c.key));
    for (const row of table.rows) sheet.addRow(row);
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  fileName(reportId: string, format: ReportFormat, at: Date): string {
    return 'openmap-' + reportId.replaceAll('_', '-') + '-' + at.toISOString().slice(0, 'YYYY-MM-DDTHH-MM'.length).replaceAll(':', '-') + '.' + format;
  }

  // --- schedules ----------------------------------------------------------------------------------------------

  async schedules(tenantId: string): Promise<ReportScheduleView[]> {
    const rows = await this.prisma.client.reportSchedule.findMany({ where: { tenantId }, orderBy: [{ reportId: 'asc' }, { createdAt: 'asc' }] });
    return rows.map(scheduleView);
  }

  async upsertSchedule(tenantId: string, actor: string, id: string | null, input: ReportScheduleInput, now: Date = new Date()): Promise<ReportScheduleView> {
    const data = {
      reportId: input.reportId,
      days: reportDays(input.reportId, input.days),
      format: input.format,
      cadence: input.cadence,
      hourUtc: input.hourUtc,
      dayOfWeek: input.cadence === 'weekly' ? input.dayOfWeek : null,
      dayOfMonth: input.cadence === 'monthly' ? input.dayOfMonth : null,
      enabled: input.enabled,
      nextRunAt: nextReportRun(input, now),
    };
    const saved = await this.outbox.transaction(tenantId, async ({ tx, emit }) => {
      let row: ScheduleRow;
      if (id === null) row = await tx.reportSchedule.create({ data: { ...data, tenantId, createdBy: actor } });
      else {
        const found = await tx.reportSchedule.findFirst({ where: { id, tenantId } });
        if (found === null) throw new NotFoundException('report schedule ' + id + ' not found');
        row = await tx.reportSchedule.update({ where: { id }, data });
      }
      await emit({ type: 'openmap.audit.action', subject: row.id, data: { action: 'reports.schedule.saved', reportId: row.reportId, cadence: row.cadence, enabled: row.enabled, by: actor } });
      return row;
    });
    return scheduleView(saved);
  }

  async deleteSchedule(tenantId: string, actor: string, id: string): Promise<boolean> {
    await this.outbox.transaction(tenantId, async ({ tx, emit }) => {
      const deleted = await tx.reportSchedule.deleteMany({ where: { id, tenantId } });
      if (deleted.count === 0) throw new NotFoundException('report schedule ' + id + ' not found');
      await emit({ type: 'openmap.audit.action', subject: id, data: { action: 'reports.schedule.deleted', by: actor } });
    });
    return true;
  }

  async runs(tenantId: string, scheduleId: string | null, limit: number): Promise<ReportRunView[]> {
    const rows = await this.prisma.client.reportRun.findMany({
      where: { tenantId, ...(scheduleId === null ? {} : { scheduleId }) },
      orderBy: { startedAt: 'desc' },
      take: Math.min(Math.max(1, limit), REPORTS.runsListLimit),
    });
    return rows.map(runView);
  }

  /** Runs a schedule now (by hand or when due): computes the report, stores the file, records and announces the run. */
  async runSchedule(tenantId: string, scheduleId: string, trigger: ReportTrigger, actor: string, now: Date = new Date()): Promise<ReportRunView> {
    const schedule = await this.prisma.client.reportSchedule.findFirst({ where: { id: scheduleId, tenantId } });
    if (schedule === null) throw new NotFoundException('report schedule ' + scheduleId + ' not found');
    return this.export(schedule, trigger, actor, now);
  }

  private async export(schedule: ScheduleRow, trigger: ReportTrigger, actor: string, now: Date): Promise<ReportRunView> {
    const runId = randomUUID();
    const format = schedule.format as ReportFormat;
    const reportId = schedule.reportId as ReportId;
    const startedAt = new Date();
    return withSpan(TRACER_NAME, 'reports.export', { 'openmap.tenant': schedule.tenantId, 'report.id': reportId, 'report.trigger': trigger }, async () => {
      let result: { status: 'succeeded'; rows: number; bytes: number; path: string } | { status: 'failed'; error: string };
      try {
        const table = await this.table(schedule.tenantId, reportId, schedule.days, now);
        const body = await this.file(table, format);
        const path = join(this.env.REPORTS_DIR, schedule.tenantId, runId + '.' + format);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, body);
        result = { status: 'succeeded', rows: table.rows.length, bytes: body.length, path };
      } catch (err) {
        result = { status: 'failed', error: err instanceof Error ? err.message : String(err) };
      }
      const finishedAt = new Date();
      const run = await this.outbox.transaction(schedule.tenantId, async ({ tx, emit }) => {
        const row = await tx.reportRun.create({
          data: {
            id: runId,
            tenantId: schedule.tenantId,
            scheduleId: schedule.id,
            reportId,
            days: schedule.days,
            format,
            trigger,
            status: result.status,
            rows: result.status === 'succeeded' ? result.rows : null,
            bytes: result.status === 'succeeded' ? result.bytes : null,
            path: result.status === 'succeeded' ? result.path : null,
            error: result.status === 'failed' ? result.error : null,
            startedAt,
            finishedAt,
            requestedBy: actor,
          },
        });
        await tx.reportSchedule.update({ where: { id: schedule.id }, data: { lastRunAt: finishedAt, lastStatus: result.status, lastError: result.status === 'failed' ? result.error : null } });
        await emit({
          type: REPORTS.exportedEvent,
          subject: row.id,
          data: {
            title: reportId,
            reportId,
            scheduleId: schedule.id,
            runId: row.id,
            format,
            status: result.status,
            ...(result.status === 'succeeded' ? { rows: result.rows } : { error: result.error }),
            by: actor,
          },
        });
        return row;
      });
      this.metrics.reportRuns.inc({ report: reportId, trigger, status: result.status });
      return runView(run);
    });
  }

  /** Claims and runs the due schedules (at most REPORTS.schedulesPerTick), moving each one's next run first. */
  async runDue(now: Date = new Date()): Promise<number> {
    const due = await this.prisma.client.reportSchedule.findMany({ where: { enabled: true, nextRunAt: { lte: now } }, orderBy: { nextRunAt: 'asc' }, take: REPORTS.schedulesPerTick });
    let ran = 0;
    for (const s of due) {
      const next = nextReportRun({ cadence: s.cadence as ReportScheduleInput['cadence'], hourUtc: s.hourUtc, dayOfWeek: s.dayOfWeek, dayOfMonth: s.dayOfMonth }, now);
      const claimed = await this.prisma.client.reportSchedule.updateMany({ where: { id: s.id, nextRunAt: s.nextRunAt }, data: { nextRunAt: next } });
      if (claimed.count === 0) continue;
      await this.export(s, 'schedule', 'schedule', now);
      ran += 1;
    }
    return ran;
  }

  /** Removes the exports older than REPORTS.retentionDays, file and row (of one tenant when given). */
  async prune(now: Date = new Date(), tenantId: string | null = null): Promise<number> {
    const before = new Date(now.getTime() - REPORTS.retentionDays * MS_PER_DAY);
    const old = await this.prisma.client.reportRun.findMany({ where: { startedAt: { lt: before }, ...(tenantId === null ? {} : { tenantId }) }, select: { id: true, path: true } });
    for (const r of old) if (r.path !== null) await rm(r.path, { force: true });
    if (old.length > 0) await this.prisma.client.reportRun.deleteMany({ where: { id: { in: old.map((r) => r.id) } } });
    return old.length;
  }

  /** A stored export's bytes and download name; not found when the run failed, was pruned or is another tenant's. */
  async runFile(tenantId: string, runId: string): Promise<{ body: Buffer; fileName: string; format: ReportFormat }> {
    const run = await this.prisma.client.reportRun.findFirst({ where: { id: runId, tenantId } });
    if (run === null || run.path === null) throw new NotFoundException('report export ' + runId + ' not found');
    const format = run.format as ReportFormat;
    try {
      return { body: await readFile(run.path), fileName: this.fileName(run.reportId, format, run.startedAt), format };
    } catch {
      throw new NotFoundException('report export ' + runId + ' is no longer stored');
    }
  }
}
