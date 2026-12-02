// T-664 REQ-UI-021 (ADR-078) — the reports contract: every report has columns and a sane day parameter, a requested day
// value is clamped to the report's bounds, CSV quotes what needs quoting, a schedule names the day its cadence needs,
// and the next run is the schedule's hour on the next matching day, strictly after the given instant.
import { REPORTS } from '@openmap/constants';
import { describe, expect, it } from 'vitest';
import { REPORT_DEFINITIONS, REPORT_IDS, nextReportRun, reportCsv, reportDays, reportScheduleInputSchema } from './reports.js';

const base = { reportId: 'incidents' as const, days: 30, format: 'csv' as const, hourUtc: 6, dayOfWeek: null, dayOfMonth: null, enabled: true };

describe('reports contract', () => {
  it('defines every report with columns and a bounded day parameter', () => {
    for (const id of REPORT_IDS) {
      const d = REPORT_DEFINITIONS[id];
      expect(d.id).toBe(id);
      expect(d.columns.length).toBeGreaterThan(0);
      if (d.days !== null) expect(d.days.min <= d.days.default && d.days.default <= d.days.max).toBe(true);
    }
  });

  it('clamps a requested day value to the report and ignores it where there is none', () => {
    expect(reportDays('stale_cis', undefined)).toBe(REPORTS.defaultStaleDays);
    expect(reportDays('stale_cis', 0)).toBe(1);
    expect(reportDays('stale_cis', REPORTS.maxDays + 1)).toBe(REPORTS.maxDays);
    expect(reportDays('ci_inventory', 30)).toBeNull();
  });

  it('writes CSV with the column keys as header and quotes separators', () => {
    const csv = reportCsv({ columns: [{ key: 'name', type: 'text' }, { key: 'count', type: 'number' }], rows: [['a, b', 2], ['say "hi"', null]] });
    expect(csv).toBe('name,count\r\n"a, b",2\r\n"say ""hi""",\r\n');
  });

  it('requires the day a weekly or monthly schedule runs on', () => {
    expect(reportScheduleInputSchema.safeParse({ ...base, cadence: 'daily' }).success).toBe(true);
    expect(reportScheduleInputSchema.safeParse({ ...base, cadence: 'weekly' }).success).toBe(false);
    expect(reportScheduleInputSchema.safeParse({ ...base, cadence: 'weekly', dayOfWeek: 1 }).success).toBe(true);
    expect(reportScheduleInputSchema.safeParse({ ...base, cadence: 'monthly', dayOfMonth: REPORTS.maxDayOfMonth + 1 }).success).toBe(false);
  });

  it('computes the next run strictly after the instant', () => {
    // Wednesday 2026-12-02 10:00 UTC.
    const now = new Date('2026-12-02T10:00:00.000Z');
    expect(nextReportRun({ cadence: 'daily', hourUtc: 6, dayOfWeek: null, dayOfMonth: null }, now).toISOString()).toBe('2026-12-03T06:00:00.000Z');
    expect(nextReportRun({ cadence: 'daily', hourUtc: 11, dayOfWeek: null, dayOfMonth: null }, now).toISOString()).toBe('2026-12-02T11:00:00.000Z');
    expect(nextReportRun({ cadence: 'weekly', hourUtc: 10, dayOfWeek: 3, dayOfMonth: null }, now).toISOString()).toBe('2026-12-09T10:00:00.000Z');
    expect(nextReportRun({ cadence: 'weekly', hourUtc: 8, dayOfWeek: 1, dayOfMonth: null }, now).toISOString()).toBe('2026-12-07T08:00:00.000Z');
    expect(nextReportRun({ cadence: 'monthly', hourUtc: 0, dayOfWeek: null, dayOfMonth: 1 }, now).toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(nextReportRun({ cadence: 'monthly', hourUtc: 0, dayOfWeek: null, dayOfMonth: 28 }, now).toISOString()).toBe('2026-12-28T00:00:00.000Z');
  });
});
