// REQ-UI-021 (ADR-078) — standard reports and scheduled exports as the Reports screen reads and writes them.
import { queryOptions } from '@tanstack/react-query';
import type { ReportCadence, ReportColumn, ReportFormat, ReportId, ReportRunStatus, ReportTrigger, ReportValue } from '@openmap/contracts';
import { gql } from './graphql';

export interface ReportDefinitionView {
  id: ReportId;
  columns: ReportColumn[];
  days: { default: number; min: number; max: number } | null;
}

export interface ReportResult {
  reportId: ReportId;
  days: number | null;
  generatedAt: string;
  columns: ReportColumn[];
  rows: ReportValue[][];
  totalRows: number;
}

export interface ReportSchedule {
  id: string;
  reportId: ReportId;
  days: number | null;
  format: ReportFormat;
  cadence: ReportCadence;
  hourUtc: number;
  dayOfWeek: number | null;
  dayOfMonth: number | null;
  enabled: boolean;
  nextRunAt: string;
  lastRunAt: string | null;
  lastStatus: ReportRunStatus | null;
  lastError: string | null;
  createdBy: string;
}

export interface ReportRun {
  id: string;
  scheduleId: string | null;
  reportId: ReportId;
  format: ReportFormat;
  trigger: ReportTrigger;
  status: ReportRunStatus;
  rows: number | null;
  error: string | null;
  startedAt: string;
  downloadPath: string | null;
}

export interface ReportScheduleInput {
  reportId: ReportId;
  days: number | null;
  format: ReportFormat;
  cadence: ReportCadence;
  hourUtc: number;
  dayOfWeek: number | null;
  dayOfMonth: number | null;
  enabled: boolean;
}

const SCHEDULE = 'id reportId days format cadence hourUtc dayOfWeek dayOfMonth enabled nextRunAt lastRunAt lastStatus lastError createdBy';
const RUN = 'id scheduleId reportId format trigger status rows error startedAt downloadPath';

export const reportsKey = ['reports'] as const;

export function reportCatalogueQuery() {
  return queryOptions({
    queryKey: [...reportsKey, 'catalogue'] as const,
    queryFn: ({ signal }) =>
      gql<{ reportCatalogue: ReportDefinitionView[] }>('query ReportCatalogue { reportCatalogue { id columns { key type } days { default min max } } }', undefined, signal).then((d) => d.reportCatalogue),
    staleTime: Infinity,
  });
}

export function runReportQuery(reportId: ReportId | null, days: number | null) {
  return queryOptions({
    queryKey: [...reportsKey, 'run', reportId, days] as const,
    queryFn: ({ signal }) =>
      gql<{ runReport: ReportResult }>(
        'query RunReport($reportId: String!, $days: Int) { runReport(reportId: $reportId, days: $days) { reportId days generatedAt columns { key type } rows totalRows } }',
        { reportId, days },
        signal,
      ).then((d) => d.runReport),
    enabled: reportId !== null,
  });
}

export function reportSchedulesQuery() {
  return queryOptions({
    queryKey: [...reportsKey, 'schedules'] as const,
    queryFn: ({ signal }) =>
      gql<{ reportSchedules: ReportSchedule[]; reportRuns: ReportRun[] }>('query ReportSchedules { reportSchedules { ' + SCHEDULE + ' } reportRuns { ' + RUN + ' } }', undefined, signal),
  });
}

export function saveReportSchedule(id: string | null, input: ReportScheduleInput): Promise<ReportSchedule> {
  return gql<{ upsertReportSchedule: ReportSchedule }>('mutation SaveReportSchedule($id: UUID, $input: ReportScheduleInput!) { upsertReportSchedule(id: $id, input: $input) { ' + SCHEDULE + ' } }', { id, input }).then(
    (d) => d.upsertReportSchedule,
  );
}

export function deleteReportSchedule(id: string): Promise<boolean> {
  return gql<{ deleteReportSchedule: boolean }>('mutation DeleteReportSchedule($id: UUID!) { deleteReportSchedule(id: $id) }', { id }).then((d) => d.deleteReportSchedule);
}

export function runReportSchedule(id: string): Promise<ReportRun> {
  return gql<{ runReportSchedule: ReportRun }>('mutation RunReportSchedule($id: UUID!) { runReportSchedule(id: $id) { ' + RUN + ' } }', { id }).then((d) => d.runReportSchedule);
}

/** The API path that downloads a report computed now. */
export function reportExportPath(reportId: ReportId, format: ReportFormat, days: number | null): string {
  return '/reports/' + reportId + '/export?format=' + format + (days === null ? '' : '&days=' + String(days));
}
