'use client';
// REQ-UI-021 (ADR-078) — the Reports screen:
// - the standard reports; choosing one computes it now and previews its first rows (the download carries every row),
//   with its look-back or look-ahead in days where it has one, and downloads it as CSV or XLSX;
// - scheduled exports (operators): a report on a daily, weekly or monthly cadence at an hour UTC, in a format; each
//   run stores the file and announces it to the notification channels subscribed to report exports; run one now,
//   pause or resume it, delete it;
// - the recent exports with their status, rows and a download of the stored file.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { REPORTS, ROLES, TIME } from '@openmap/constants';
import { REPORT_CADENCES, REPORT_FORMATS, type ReportCadence, type ReportColumn, type ReportFormat, type ReportId, type ReportValue } from '@openmap/contracts';
import type { MessageKey } from '@openmap/i18n';
import { Card, SectionTitle, Tag, cx } from '@openmap/ui';
import { useState, type SyntheticEvent, type ReactNode } from 'react';
import { Button, Select, TextInput, rowClass, tableClass, tdClass, thClass, theadClass } from '@/components/common/controls';
import { QueryState } from '@/components/common/QueryState';
import { useCan } from '@/lib/auth';
import { downloadFromApi } from '@/lib/graphql';
import {
  deleteReportSchedule,
  reportCatalogueQuery,
  reportExportPath,
  reportSchedulesQuery,
  reportsKey,
  runReportQuery,
  runReportSchedule,
  saveReportSchedule,
  type ReportSchedule,
} from '@/lib/reports-queries';
import { useFormatters, useT, type Translate } from '@/providers';

const labelClass = 'flex flex-col gap-om-4 text-om-2xs font-semibold uppercase tracking-[0.08em] text-om-muted';
const WEEKDAYS = Array.from({ length: TIME.daysPerWeek }, (_, d) => d);
const HOURS = Array.from({ length: TIME.hoursPerDay }, (_, h) => h);
const hourLabel = (h: number): string => String(h).padStart(REPORTS.hourDigits, '0') + ':00';
const DAYS_OF_MONTH = Array.from({ length: REPORTS.maxDayOfMonth }, (_, d) => d + 1);

function title(t: Translate, id: string): string {
  return t(('reports.' + id + '.title') as MessageKey);
}

function cadenceText(t: Translate, s: Pick<ReportSchedule, 'cadence' | 'hourUtc' | 'dayOfWeek' | 'dayOfMonth'>): string {
  const hour = hourLabel(s.hourUtc);
  if (s.cadence === 'weekly') return t('reports.cadenceText.weekly', { day: t(('reports.weekday.' + String(s.dayOfWeek ?? 0)) as MessageKey), hour });
  if (s.cadence === 'monthly') return t('reports.cadenceText.monthly', { day: String(s.dayOfMonth ?? 1), hour });
  return t('reports.cadenceText.daily', { hour });
}

function Cell({ column, value }: { column: ReportColumn; value: ReportValue }): ReactNode {
  const format = useFormatters();
  if (value === null || value === '') return null;
  if (column.type === 'number' && typeof value === 'number') return <span className="font-mono">{format.number(value)}</span>;
  if (column.type === 'datetime' && typeof value === 'string') return <>{format.dateTime(value)}</>;
  if (column.type === 'date' && typeof value === 'string') return <>{format.date(value)}</>;
  return <>{String(value)}</>;
}

function Preview({ reportId, days }: { reportId: ReportId; days: number | null }): ReactNode {
  const t = useT();
  const format = useFormatters();
  const result = useQuery(runReportQuery(reportId, days));
  if (result.isPending) return <QueryState status="pending" />;
  if (result.isError) return <QueryState status="error" onRetry={() => void result.refetch()} />;
  const r = result.data;
  return (
    <div className="flex flex-col gap-om-8">
      <p className="text-om-xs text-om-secondary">
        {t('reports.preview.count', { shown: format.integer(r.rows.length), total: format.integer(r.totalRows), at: format.dateTime(r.generatedAt) })}
      </p>
      {r.rows.length === 0 ? (
        <p className="text-om-sm text-om-secondary">{t('reports.preview.empty')}</p>
      ) : (
        <div className="max-h-[32rem] overflow-auto">
          <table className={tableClass} aria-label={title(t, reportId)}>
            <thead className={cx(theadClass, 'sticky top-0 bg-om-surface2')}>
              <tr>
                {r.columns.map((c) => (
                  <th key={c.key} className={thClass}>
                    {t(('reports.column.' + c.key) as MessageKey)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {r.rows.map((row, i) => (
                <tr key={i} className={rowClass}>
                  {r.columns.map((c, j) => (
                    <td key={c.key} className={tdClass}>
                      <Cell column={c} value={row[j] ?? null} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function ScheduleForm({ reportId, days }: { reportId: ReportId; days: number | null }): ReactNode {
  const t = useT();
  const queryClient = useQueryClient();
  const [form, setForm] = useState({ format: 'csv' as ReportFormat, cadence: 'weekly' as ReportCadence, hourUtc: '6', dayOfWeek: '1', dayOfMonth: '1' });
  const save = useMutation({
    mutationFn: () =>
      saveReportSchedule(null, {
        reportId,
        days,
        format: form.format,
        cadence: form.cadence,
        hourUtc: Number(form.hourUtc),
        dayOfWeek: form.cadence === 'weekly' ? Number(form.dayOfWeek) : null,
        dayOfMonth: form.cadence === 'monthly' ? Number(form.dayOfMonth) : null,
        enabled: true,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: reportsKey });
    },
  });
  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    save.mutate();
  };
  return (
    <form aria-label={t('reports.schedule.form')} onSubmit={submit} className="flex flex-wrap items-end gap-om-10">
      <label className={labelClass}>
        {t('reports.schedule.cadence')}
        <Select value={form.cadence} onChange={(e) => { setForm({ ...form, cadence: e.target.value as ReportCadence }); }}>
          {REPORT_CADENCES.map((c) => (
            <option key={c} value={c}>
              {t(('reports.cadence.' + c) as MessageKey)}
            </option>
          ))}
        </Select>
      </label>
      {form.cadence === 'weekly' ? (
        <label className={labelClass}>
          {t('reports.schedule.dayOfWeek')}
          <Select value={form.dayOfWeek} onChange={(e) => { setForm({ ...form, dayOfWeek: e.target.value }); }}>
            {WEEKDAYS.map((d) => (
              <option key={d} value={d}>
                {t(('reports.weekday.' + String(d)) as MessageKey)}
              </option>
            ))}
          </Select>
        </label>
      ) : null}
      {form.cadence === 'monthly' ? (
        <label className={labelClass}>
          {t('reports.schedule.dayOfMonth')}
          <Select value={form.dayOfMonth} onChange={(e) => { setForm({ ...form, dayOfMonth: e.target.value }); }}>
            {DAYS_OF_MONTH.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </Select>
        </label>
      ) : null}
      <label className={labelClass}>
        {t('reports.schedule.hour')}
        <Select value={form.hourUtc} onChange={(e) => { setForm({ ...form, hourUtc: e.target.value }); }}>
          {HOURS.map((h) => (
            <option key={h} value={h}>
              {hourLabel(h)}
            </option>
          ))}
        </Select>
      </label>
      <label className={labelClass}>
        {t('reports.schedule.format')}
        <Select value={form.format} onChange={(e) => { setForm({ ...form, format: e.target.value as ReportFormat }); }}>
          {REPORT_FORMATS.map((f) => (
            <option key={f} value={f}>
              {t(('reports.format.' + f) as MessageKey)}
            </option>
          ))}
        </Select>
      </label>
      <Button type="submit" disabled={save.isPending}>
        {t('reports.schedule.save')}
      </Button>
      {save.isError ? (
        <p role="alert" className="text-om-xs text-om-state-down">
          {save.error.message}
        </p>
      ) : null}
    </form>
  );
}

function Schedules(): ReactNode {
  const t = useT();
  const format = useFormatters();
  const can = useCan();
  const operator = can(ROLES.operator);
  const queryClient = useQueryClient();
  const data = useQuery(reportSchedulesQuery());
  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: reportsKey });
  };
  const runNow = useMutation({ mutationFn: (id: string) => runReportSchedule(id), onSuccess: refresh });
  const remove = useMutation({ mutationFn: (id: string) => deleteReportSchedule(id), onSuccess: refresh });
  const toggle = useMutation({
    mutationFn: (s: ReportSchedule) =>
      saveReportSchedule(s.id, { reportId: s.reportId, days: s.days, format: s.format, cadence: s.cadence, hourUtc: s.hourUtc, dayOfWeek: s.dayOfWeek, dayOfMonth: s.dayOfMonth, enabled: !s.enabled }),
    onSuccess: refresh,
  });
  const failed = [runNow, remove, toggle].find((m) => m.isError);
  if (data.isPending) return <QueryState status="pending" />;
  if (data.isError) return <QueryState status="error" onRetry={() => void data.refetch()} />;
  const { reportSchedules: schedules, reportRuns: runs } = data.data;
  return (
    <>
      <Card padding="24" className="flex flex-col gap-om-12">
        <SectionTitle as="h2" size="sm" description={t('reports.schedules.subtitle')}>
          {t('reports.schedules.title')}
        </SectionTitle>
        {failed !== undefined ? (
          <p role="alert" className="text-om-xs text-om-state-down">
            {failed.error.message}
          </p>
        ) : null}
        {schedules.length === 0 ? (
          <p className="text-om-sm text-om-secondary">{t('reports.schedules.empty')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className={tableClass} aria-label={t('reports.schedules.title')}>
              <thead className={theadClass}>
                <tr>
                  <th className={thClass}>{t('reports.schedules.report')}</th>
                  <th className={thClass}>{t('reports.schedules.when')}</th>
                  <th className={thClass}>{t('reports.schedule.format')}</th>
                  <th className={thClass}>{t('reports.schedules.next')}</th>
                  <th className={thClass}>{t('reports.schedules.last')}</th>
                  {operator ? <th className={thClass}>{t('reports.actions')}</th> : null}
                </tr>
              </thead>
              <tbody>
                {schedules.map((s) => (
                  <tr key={s.id} className={rowClass}>
                    <td className={tdClass}>{title(t, s.reportId)}</td>
                    <td className={tdClass}>{cadenceText(t, s)}</td>
                    <td className={tdClass}>{t(('reports.format.' + s.format) as MessageKey)}</td>
                    <td className={tdClass}>{s.enabled ? format.dateTime(s.nextRunAt) : <Tag>{t('reports.schedules.paused')}</Tag>}</td>
                    <td className={tdClass}>
                      {s.lastStatus === null ? (
                        ''
                      ) : (
                        <Tag variant="state" state={s.lastStatus === 'succeeded' ? 'healthy' : 'down'}>
                          {t(('reports.status.' + s.lastStatus) as MessageKey)}
                        </Tag>
                      )}
                    </td>
                    {operator ? (
                      <td className={cx(tdClass, 'flex flex-wrap gap-om-6')}>
                        <Button tone="quiet" disabled={runNow.isPending} aria-label={t('reports.schedules.runNowOf', { report: title(t, s.reportId) })} onClick={() => { runNow.mutate(s.id); }}>
                          {t('reports.schedules.runNow')}
                        </Button>
                        <Button tone="quiet" disabled={toggle.isPending} onClick={() => { toggle.mutate(s); }}>
                          {s.enabled ? t('reports.schedules.pause') : t('reports.schedules.resume')}
                        </Button>
                        <Button tone="danger" disabled={remove.isPending} aria-label={t('reports.schedules.deleteOf', { report: title(t, s.reportId) })} onClick={() => { remove.mutate(s.id); }}>
                          {t('reports.schedules.delete')}
                        </Button>
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <Card padding="24" className="flex flex-col gap-om-12">
        <SectionTitle as="h2" size="sm" description={t('reports.runs.subtitle', { days: String(REPORTS.retentionDays) })}>
          {t('reports.runs.title')}
        </SectionTitle>
        {runs.length === 0 ? (
          <p className="text-om-sm text-om-secondary">{t('reports.runs.empty')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className={tableClass} aria-label={t('reports.runs.title')}>
              <thead className={theadClass}>
                <tr>
                  <th className={thClass}>{t('reports.schedules.report')}</th>
                  <th className={thClass}>{t('reports.runs.when')}</th>
                  <th className={thClass}>{t('reports.runs.trigger')}</th>
                  <th className={thClass}>{t('reports.runs.status')}</th>
                  <th className={thClass}>{t('reports.runs.rows')}</th>
                  <th className={thClass}>{t('reports.runs.file')}</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((r) => (
                  <tr key={r.id} className={rowClass}>
                    <td className={tdClass}>{title(t, r.reportId)}</td>
                    <td className={tdClass}>{format.dateTime(r.startedAt)}</td>
                    <td className={tdClass}>{t(('reports.trigger.' + r.trigger) as MessageKey)}</td>
                    <td className={tdClass}>
                      <Tag variant="state" state={r.status === 'succeeded' ? 'healthy' : 'down'}>
                        {t(('reports.status.' + r.status) as MessageKey)}
                      </Tag>
                      {r.error === null ? null : <span className="ms-om-6 text-om-xs text-om-muted">{r.error}</span>}
                    </td>
                    <td className={tdClass}>{r.rows === null ? '' : format.integer(r.rows)}</td>
                    <td className={tdClass}>
                      {r.downloadPath === null ? null : (
                        <Button tone="quiet" aria-label={t('reports.runs.downloadOf', { report: title(t, r.reportId), at: format.dateTime(r.startedAt) })} onClick={() => void downloadFromApi(r.downloadPath ?? '', r.reportId + '.' + r.format)}>
                          {t(('reports.download.' + r.format) as MessageKey)}
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}

export function ReportsView(): ReactNode {
  const t = useT();
  const can = useCan();
  const catalogue = useQuery(reportCatalogueQuery());
  const [selected, setSelected] = useState<ReportId | null>(null);
  const [daysText, setDaysText] = useState<Record<string, string>>({});
  if (catalogue.isPending) return <QueryState status="pending" />;
  if (catalogue.isError) return <QueryState status="error" onRetry={() => void catalogue.refetch()} />;
  const report = catalogue.data.find((r) => r.id === selected) ?? catalogue.data[0] ?? null;
  if (report === null) return null;
  const typed = daysText[report.id];
  const days = report.days === null ? null : typed === undefined || typed.trim() === '' ? report.days.default : Number(typed);

  return (
    <div className="flex flex-col gap-om-24">
      <SectionTitle as="h1" size="lg" eyebrow={t('app.name')} description={t('reports.subtitle')}>
        {t('reports.title')}
      </SectionTitle>
      <div className="grid grid-cols-1 gap-om-16 lg:grid-cols-[18rem_1fr]">
        <Card padding="16" className="flex flex-col gap-om-4 self-start">
          <ul className="flex flex-col gap-om-2" aria-label={t('reports.catalogue')}>
            {catalogue.data.map((r) => (
              <li key={r.id}>
                <button
                  type="button"
                  aria-pressed={r.id === report.id}
                  onClick={() => { setSelected(r.id); }}
                  className={cx('w-full rounded-om-control px-om-10 py-om-8 text-start text-om-sm transition-colors duration-om-fast hover:bg-om-cyan/8', r.id === report.id ? 'bg-om-cyan/15 text-om-primary' : 'text-om-secondary')}
                >
                  {title(t, r.id)}
                </button>
              </li>
            ))}
          </ul>
        </Card>
        <Card padding="24" className="flex flex-col gap-om-12">
          <SectionTitle as="h2" size="sm" description={t(('reports.' + report.id + '.description') as MessageKey)}>
            {title(t, report.id)}
          </SectionTitle>
          <div className="flex flex-wrap items-end gap-om-10">
            {report.days === null ? null : (
              <label className={labelClass}>
                {t(('reports.' + report.id + '.days') as MessageKey)}
                <TextInput type="number" min={report.days.min} max={report.days.max} value={typed ?? String(report.days.default)} onChange={(e) => { setDaysText({ ...daysText, [report.id]: e.target.value }); }} className="w-28" />
              </label>
            )}
            {REPORT_FORMATS.map((f) => (
              <Button key={f} tone="quiet" onClick={() => void downloadFromApi(reportExportPath(report.id, f, days), report.id + '.' + f)}>
                {t(('reports.download.' + f) as MessageKey)}
              </Button>
            ))}
          </div>
          <Preview reportId={report.id} days={days} />
          {can(ROLES.operator) ? (
            <div className="flex flex-col gap-om-8 border-t border-om-border-glass pt-om-12">
              <h3 className="text-om-xs font-semibold text-om-secondary">{t('reports.schedule.title')}</h3>
              <ScheduleForm reportId={report.id} days={days} />
            </div>
          ) : null}
        </Card>
      </div>
      <Schedules />
    </div>
  );
}
