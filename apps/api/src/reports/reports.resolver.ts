// REQ-UI-021 (ADR-078) — Query.reportCatalogue / runReport / reportSchedules / reportRuns (analysts and above) and the
// schedule mutations (operators).
import { Args, Mutation, Query, Resolver } from '@nestjs/graphql';
import { REPORTS } from '@openmap/constants';
import { REPORT_DEFINITIONS, REPORT_IDS, reportIdSchema, reportScheduleInputSchema, type ReportDefinition } from '@openmap/contracts';
import { z } from 'zod';
import { Roles } from '../auth/roles.decorator.js';
import { ROLES } from '../auth/roles.js';
import { parseInput } from '../common/validation.js';
import { TenantContext } from '../tenant/tenant.context.js';
import { ReportsService, type ReportRunView, type ReportScheduleView } from './reports.service.js';

const runArgs = z.object({ reportId: reportIdSchema, days: z.number().int().nullish() });
const runsArgs = z.object({ scheduleId: z.uuid().nullish(), limit: z.number().int().positive().nullish() });
const idArg = z.uuid();

export interface ReportResultView {
  reportId: string;
  days: number | null;
  generatedAt: string;
  columns: ReportDefinition['columns'];
  rows: unknown[];
  totalRows: number;
}

@Resolver()
export class ReportsResolver {
  constructor(
    private readonly service: ReportsService,
    private readonly tenant: TenantContext,
  ) {}

  @Query('reportCatalogue')
  @Roles(ROLES.analyst)
  reportCatalogue(): ReportDefinition[] {
    return REPORT_IDS.map((id) => REPORT_DEFINITIONS[id]);
  }

  @Query('runReport')
  @Roles(ROLES.analyst)
  async runReport(@Args('reportId') reportId: unknown, @Args('days') days: unknown): Promise<ReportResultView> {
    const a = parseInput(runArgs, { reportId, days }, 'runReport arguments');
    const table = await this.service.table(this.tenant.tenantId, a.reportId, a.days ?? null);
    return { ...table, rows: table.rows.slice(0, REPORTS.previewRows), totalRows: table.rows.length };
  }

  @Query('reportSchedules')
  @Roles(ROLES.analyst)
  reportSchedules(): Promise<ReportScheduleView[]> {
    return this.service.schedules(this.tenant.tenantId);
  }

  @Query('reportRuns')
  @Roles(ROLES.analyst)
  reportRuns(@Args('scheduleId') scheduleId: unknown, @Args('limit') limit: unknown): Promise<ReportRunView[]> {
    const a = parseInput(runsArgs, { scheduleId, limit }, 'reportRuns arguments');
    return this.service.runs(this.tenant.tenantId, a.scheduleId ?? null, a.limit ?? REPORTS.runsListLimit);
  }

  @Mutation('upsertReportSchedule')
  @Roles(ROLES.operator)
  upsertReportSchedule(@Args('id') id: unknown, @Args('input') input: unknown): Promise<ReportScheduleView> {
    const scheduleId = parseInput(idArg.nullish(), id, 'report schedule id') ?? null;
    const record = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
    const value = { days: null, dayOfWeek: null, dayOfMonth: null, ...record };
    return this.service.upsertSchedule(this.tenant.tenantId, this.tenant.username, scheduleId, parseInput(reportScheduleInputSchema, value, 'ReportScheduleInput'));
  }

  @Mutation('deleteReportSchedule')
  @Roles(ROLES.operator)
  deleteReportSchedule(@Args('id') id: unknown): Promise<boolean> {
    return this.service.deleteSchedule(this.tenant.tenantId, this.tenant.username, parseInput(idArg, id, 'report schedule id'));
  }

  @Mutation('runReportSchedule')
  @Roles(ROLES.operator)
  runReportSchedule(@Args('id') id: unknown): Promise<ReportRunView> {
    return this.service.runSchedule(this.tenant.tenantId, parseInput(idArg, id, 'report schedule id'), 'manual', this.tenant.username);
  }
}
