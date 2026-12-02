// REQ-UI-021 (ADR-078) — standard reports and scheduled exports. A report is a fixed definition (its columns, and
// whether it takes a look-back or look-ahead in days) that the API computes from the stores of record; it is previewed
// on the Reports screen, downloaded as CSV or XLSX, and run on a schedule (daily, weekly or monthly at an hour, UTC)
// that stores the file and announces it as `openmap.report.exported`, so the tenant's notification channels carry a
// link to it. Titles and column names are i18n keys (`reports.<id>.title`, `reports.column.<key>`).
import { REPORTS as LIMITS } from '@openmap/constants';
import { z } from 'zod';
import { csvField } from './import.js';

export const REPORT_IDS = [
  'ci_inventory',
  'hardware_inventory',
  'warranty_expiring',
  'end_of_support',
  'stale_cis',
  'incidents',
  'software_installs',
  'rack_capacity',
] as const;
export type ReportId = (typeof REPORT_IDS)[number];
export const reportIdSchema = z.enum(REPORT_IDS);

export const REPORT_COLUMN_TYPES = ['text', 'number', 'date', 'datetime'] as const;
export type ReportColumnType = (typeof REPORT_COLUMN_TYPES)[number];
export const REPORT_FORMATS = ['csv', 'xlsx'] as const;
export type ReportFormat = (typeof REPORT_FORMATS)[number];
export const REPORT_CADENCES = ['daily', 'weekly', 'monthly'] as const;
export type ReportCadence = (typeof REPORT_CADENCES)[number];
export const REPORT_RUN_STATUSES = ['succeeded', 'failed'] as const;
export type ReportRunStatus = (typeof REPORT_RUN_STATUSES)[number];
export const REPORT_TRIGGERS = ['schedule', 'manual'] as const;
export type ReportTrigger = (typeof REPORT_TRIGGERS)[number];

export interface ReportColumn {
  key: string;
  type: ReportColumnType;
}

/** A report's day parameter: how far back (stale CIs, incidents) or ahead (warranty, end of support) it looks. */
export interface ReportDays {
  default: number;
  min: number;
  max: number;
}

export interface ReportDefinition {
  id: ReportId;
  columns: readonly ReportColumn[];
  days: ReportDays | null;
}

const col = (key: string, type: ReportColumnType = 'text'): ReportColumn => ({ key, type });
const days = (d: number): ReportDays => ({ default: d, min: 1, max: LIMITS.maxDays });

export const REPORT_DEFINITIONS: Readonly<Record<ReportId, ReportDefinition>> = {
  ci_inventory: { id: 'ci_inventory', columns: [col('layer'), col('type'), col('lifecycle'), col('count', 'number')], days: null },
  hardware_inventory: {
    id: 'hardware_inventory',
    columns: [col('name'), col('type'), col('manufacturer'), col('model'), col('serialNumber'), col('lifecycle'), col('lastSeen', 'datetime')],
    days: null,
  },
  warranty_expiring: {
    id: 'warranty_expiring',
    columns: [col('assetTag'), col('name'), col('manufacturer'), col('model'), col('serialNumber'), col('warrantyEnds', 'date'), col('daysLeft', 'number')],
    days: days(LIMITS.defaultWarrantyDays),
  },
  end_of_support: {
    id: 'end_of_support',
    columns: [col('assetTag'), col('name'), col('manufacturer'), col('model'), col('endOfSupport', 'date'), col('daysLeft', 'number')],
    days: days(LIMITS.defaultEndOfSupportDays),
  },
  stale_cis: { id: 'stale_cis', columns: [col('name'), col('type'), col('layer'), col('lastSeen', 'datetime'), col('daysSinceSeen', 'number')], days: days(LIMITS.defaultStaleDays) },
  incidents: {
    id: 'incidents',
    columns: [col('title'), col('severity'), col('state'), col('source'), col('openedAt', 'datetime'), col('resolvedAt', 'datetime'), col('minutesOpen', 'number'), col('breached')],
    days: days(LIMITS.defaultIncidentDays),
  },
  software_installs: { id: 'software_installs', columns: [col('name'), col('version'), col('vendor'), col('installs', 'number')], days: null },
  rack_capacity: {
    id: 'rack_capacity',
    columns: [col('rack'), col('room'), col('units', 'number'), col('occupiedUnits', 'number'), col('freeUnits', 'number'), col('ratedWatts', 'number'), col('currentWatts', 'number')],
    days: null,
  },
};

/** The day value a run uses: the request's, clamped to the report's bounds, or the report's default; null for none. */
export function reportDays(id: ReportId, requested: number | null | undefined): number | null {
  const d = REPORT_DEFINITIONS[id].days;
  if (d === null) return null;
  if (requested === null || requested === undefined || !Number.isFinite(requested)) return d.default;
  return Math.min(d.max, Math.max(d.min, Math.round(requested)));
}

/** A report cell: text, a number, an ISO date or instant, or nothing. */
export type ReportValue = string | number | null;

export interface ReportTable {
  reportId: ReportId;
  days: number | null;
  generatedAt: string;
  columns: readonly ReportColumn[];
  rows: ReportValue[][];
}

/** The table as CSV, header row first (the column keys, so a file reads the same in every locale). */
export function reportCsv(table: Pick<ReportTable, 'columns' | 'rows'>): string {
  const line = (values: readonly ReportValue[]): string => values.map((v) => csvField(v === null ? '' : String(v))).join(',');
  return [line(table.columns.map((c) => c.key)), ...table.rows.map(line)].join('\r\n') + '\r\n';
}

const HOURS_PER_DAY = 24;
const DAYS_PER_WEEK = 7;

export const reportScheduleInputSchema = z
  .object({
    reportId: reportIdSchema,
    days: z.number().int().positive().max(LIMITS.maxDays).nullable(),
    format: z.enum(REPORT_FORMATS),
    cadence: z.enum(REPORT_CADENCES),
    hourUtc: z.number().int().min(0).max(HOURS_PER_DAY - 1),
    /** 0 Sunday … 6 Saturday; required for a weekly schedule. */
    dayOfWeek: z.number().int().min(0).max(DAYS_PER_WEEK - 1).nullable(),
    /** 1 … 28 (every month has it); required for a monthly schedule. */
    dayOfMonth: z.number().int().min(1).max(LIMITS.maxDayOfMonth).nullable(),
    enabled: z.boolean(),
  })
  .refine((s) => s.cadence !== 'weekly' || s.dayOfWeek !== null, { path: ['dayOfWeek'], message: 'a weekly schedule needs its day of the week' })
  .refine((s) => s.cadence !== 'monthly' || s.dayOfMonth !== null, { path: ['dayOfMonth'], message: 'a monthly schedule needs its day of the month' });
export type ReportScheduleInput = z.infer<typeof reportScheduleInputSchema>;

/** The first run strictly after `after`: the schedule's hour (UTC) on the next matching day. */
export function nextReportRun(s: Pick<ReportScheduleInput, 'cadence' | 'hourUtc' | 'dayOfWeek' | 'dayOfMonth'>, after: Date): Date {
  const at = new Date(Date.UTC(after.getUTCFullYear(), after.getUTCMonth(), after.getUTCDate(), s.hourUtc));
  const matches = (d: Date): boolean =>
    s.cadence === 'daily' || (s.cadence === 'weekly' ? d.getUTCDay() === s.dayOfWeek : d.getUTCDate() === s.dayOfMonth);
  // A day of the month up to 28 recurs within 31 days and a weekday within 7, so the walk always ends in the loop.
  for (let i = 0; i <= LIMITS.maxDayOfMonth + DAYS_PER_WEEK; i += 1) {
    if (at.getTime() > after.getTime() && matches(at)) return at;
    at.setUTCDate(at.getUTCDate() + 1);
  }
  return at;
}
