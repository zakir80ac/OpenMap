// T-666 REQ-UI-021 (ADR-078) — Reports in en and ar:
// - the catalogue lists every standard report; the first is previewed with its columns and rows and the count shown;
// - choosing a report with a window previews it with its default days; changing the days previews again;
// - an operator schedules the report weekly (the mutation carries the cadence, hour, weekday and format);
// - a schedule is run now and deleted; a recent export offers its stored file.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { REPORT_DEFINITIONS, REPORT_IDS } from '@openmap/contracts';
import { LOCALES, translate, type MessageKey } from '@openmap/i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AuthModule from '@/lib/auth';
import type { AuthValue } from '@/lib/auth';
import { Providers } from '@/providers';
import { ReportsView } from './ReportsView';

const authValue = (): AuthValue =>
  ({ status: 'signed-in', user: { subject: 's1', username: 'op', displayName: 'Operator', email: 'o@bank.local', tenant: 'default', roles: ['openmap-operator'] }, reason: undefined, reasonDetail: undefined, can: () => true, getAccessToken: () => 'tok', signIn: () => Promise.resolve(undefined), completeSignIn: () => Promise.resolve('/'), signOut: () => Promise.resolve(undefined) }) as unknown as AuthValue;
vi.mock('@/lib/auth', async (importOriginal) => ({ ...(await importOriginal<typeof AuthModule>()), useAuth: () => authValue(), useCan: () => authValue().can }));

const SCHEDULE_ID = '11111111-1111-4111-8111-111111111111';
const RUN_ID = '22222222-2222-4222-8222-222222222222';
const schedule = { id: SCHEDULE_ID, reportId: 'stale_cis', days: 7, format: 'csv', cadence: 'weekly', hourUtc: 6, dayOfWeek: 1, dayOfMonth: null, enabled: true, nextRunAt: '2026-12-07T06:00:00.000Z', lastRunAt: null, lastStatus: 'succeeded', lastError: null, createdBy: 'op' };
const run = { id: RUN_ID, scheduleId: SCHEDULE_ID, reportId: 'stale_cis', format: 'csv', trigger: 'schedule', status: 'succeeded', rows: 3, error: null, startedAt: '2026-11-30T06:00:00.000Z', downloadPath: '/reports/runs/' + RUN_ID + '/file' };

interface Call {
  query: string;
  variables: Record<string, unknown> | undefined;
}
const calls: Call[] = [];

function catalogue(): unknown[] {
  return REPORT_IDS.map((id) => {
    const d = REPORT_DEFINITIONS[id];
    return { id, columns: d.columns, days: d.days };
  });
}

function respond(body: Call): unknown {
  const q = body.query;
  if (q.includes('ReportCatalogue')) return { data: { reportCatalogue: catalogue() } };
  if (q.includes('RunReport(')) {
    const id = String(body.variables?.['reportId']);
    const columns = REPORT_DEFINITIONS[id as (typeof REPORT_IDS)[number]].columns;
    const rows = id === 'ci_inventory' ? [['hardware', 'host', 'discovered', 40], ['applications', 'software_instance', 'discovered', 12]] : [columns.map((c) => (c.type === 'number' ? 9 : c.type === 'datetime' ? '2026-11-20T10:00:00.000Z' : 'srv-' + String(body.variables?.['days'])))];
    return { data: { runReport: { reportId: id, days: body.variables?.['days'] ?? null, generatedAt: '2026-12-01T09:00:00.000Z', columns, rows, totalRows: rows.length } } };
  }
  if (q.includes('ReportSchedules')) return { data: { reportSchedules: [schedule], reportRuns: [run] } };
  if (q.includes('SaveReportSchedule')) return { data: { upsertReportSchedule: { ...schedule, id: '33333333-3333-4333-8333-333333333333' } } };
  if (q.includes('RunReportSchedule')) return { data: { runReportSchedule: run } };
  if (q.includes('DeleteReportSchedule')) return { data: { deleteReportSchedule: true } };
  return { errors: [{ message: 'unexpected ' + q }] };
}

beforeEach(() => {
  calls.length = 0;
  process.env['NEXT_PUBLIC_API_URL'] = 'http://api.test';
  vi.stubGlobal(
    'fetch',
    vi.fn((_url: string, init?: RequestInit) => {
      const body = JSON.parse(init?.body as string) as Call;
      calls.push(body);
      return Promise.resolve(new Response(JSON.stringify(respond(body)), { status: 200, headers: { 'content-type': 'application/json' } }));
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe.each(LOCALES)('ReportsView (%s)', (locale) => {
  const t = (key: string, params?: Record<string, string>): string => translate(locale, key as MessageKey, params);

  it('previews the reports, schedules one and runs and deletes a schedule', async () => {
    render(
      <Providers locale={locale}>
        <ReportsView />
      </Providers>,
    );
    const list = await screen.findByRole('list', { name: t('reports.catalogue') });
    expect(within(list).getAllByRole('button')).toHaveLength(REPORT_IDS.length);
    const inventory = await screen.findByRole('table', { name: t('reports.ci_inventory.title') });
    expect(within(inventory).getByRole('columnheader', { name: t('reports.column.layer') })).toBeTruthy();
    expect(within(inventory).getByText('hardware')).toBeTruthy();
    expect(within(inventory).getAllByRole('row')).toHaveLength(3);

    fireEvent.click(within(list).getByRole('button', { name: t('reports.stale_cis.title') }));
    await screen.findByRole('table', { name: t('reports.stale_cis.title') });
    expect(calls.find((c) => c.query.includes('RunReport(') && c.variables?.['reportId'] === 'stale_cis')?.variables?.['days']).toBe(REPORT_DEFINITIONS.stale_cis.days?.default);
    fireEvent.change(screen.getByRole('spinbutton', { name: t('reports.stale_cis.days') }), { target: { value: '30' } });
    await waitFor(() => {
      expect(calls.some((c) => c.query.includes('RunReport(') && c.variables?.['days'] === 30)).toBe(true);
    });

    const form = screen.getByRole('form', { name: t('reports.schedule.form') });
    fireEvent.change(within(form).getByRole('combobox', { name: t('reports.schedule.dayOfWeek') }), { target: { value: '3' } });
    fireEvent.change(within(form).getByRole('combobox', { name: t('reports.schedule.format') }), { target: { value: 'xlsx' } });
    fireEvent.click(within(form).getByRole('button', { name: t('reports.schedule.save') }));
    await waitFor(() => {
      expect(calls.find((c) => c.query.includes('SaveReportSchedule'))?.variables).toEqual({
        id: null,
        input: { reportId: 'stale_cis', days: 30, format: 'xlsx', cadence: 'weekly', hourUtc: 6, dayOfWeek: 3, dayOfMonth: null, enabled: true },
      });
    });

    const schedules = await screen.findByRole('table', { name: t('reports.schedules.title') });
    expect(within(schedules).getByText(t('reports.cadenceText.weekly', { day: t('reports.weekday.1'), hour: '06:00' }))).toBeTruthy();
    fireEvent.click(within(schedules).getByRole('button', { name: t('reports.schedules.runNowOf', { report: t('reports.stale_cis.title') }) }));
    fireEvent.click(within(schedules).getByRole('button', { name: t('reports.schedules.deleteOf', { report: t('reports.stale_cis.title') }) }));
    await waitFor(() => {
      expect(calls.find((c) => c.query.includes('RunReportSchedule'))?.variables).toEqual({ id: SCHEDULE_ID });
      expect(calls.find((c) => c.query.includes('DeleteReportSchedule'))?.variables).toEqual({ id: SCHEDULE_ID });
    });

    const runs = screen.getByRole('table', { name: t('reports.runs.title') });
    expect(within(runs).getByText(t('reports.trigger.schedule'))).toBeTruthy();
    expect(within(runs).getByRole('button', { name: new RegExp(t('reports.stale_cis.title')) }).textContent).toBe(t('reports.download.csv'));
  });
});
