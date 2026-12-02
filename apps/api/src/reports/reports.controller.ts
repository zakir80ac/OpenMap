// REQ-UI-021 (ADR-078) — downloads, authenticated like every route, analysts and above:
// - GET /reports/:reportId/export?format=csv|xlsx&days=N: a standard report computed now, as a file;
// - GET /reports/runs/:runId/file: a stored export (from a schedule or a run by hand) of the caller's tenant.
import { BadRequestException, Controller, Get, Param, Query, Req, Res } from '@nestjs/common';
import { REPORT_FORMATS, reportIdSchema } from '@openmap/contracts';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { ROLES } from '../auth/roles.js';
import { MetricsService } from '../metrics/metrics.service.js';
import { REPORT_CONTENT_TYPE, ReportsService } from './reports.service.js';

const exportArgs = z.object({ format: z.enum(REPORT_FORMATS).default('csv'), days: z.coerce.number().int().optional() });

function attachment(reply: FastifyReply, contentType: string, fileName: string, body: Buffer): void {
  void reply.header('content-type', contentType).header('content-disposition', 'attachment; filename="' + fileName + '"').send(body);
}

@Controller('reports')
export class ReportsController {
  constructor(
    private readonly service: ReportsService,
    private readonly metrics: MetricsService,
  ) {}

  @Get(':reportId/export')
  @Roles(ROLES.analyst)
  async export(@Param('reportId') rawId: string, @Query() raw: Record<string, string | undefined>, @Req() request: AuthenticatedRequest, @Res() reply: FastifyReply): Promise<void> {
    const id = reportIdSchema.safeParse(rawId);
    const args = exportArgs.safeParse(raw);
    if (!id.success || !args.success) throw new BadRequestException('report export arguments: a report id and format=csv|xlsx, optionally days');
    const now = new Date();
    const table = await this.service.table(request.principal?.tenantId ?? '', id.data, args.data.days ?? null, now);
    const body = await this.service.file(table, args.data.format);
    this.metrics.reportRuns.inc({ report: id.data, trigger: 'download', status: 'succeeded' });
    attachment(reply, REPORT_CONTENT_TYPE[args.data.format], this.service.fileName(id.data, args.data.format, now), body);
  }

  @Get('runs/:runId/file')
  @Roles(ROLES.analyst)
  async runFile(@Param('runId') rawId: string, @Req() request: AuthenticatedRequest, @Res() reply: FastifyReply): Promise<void> {
    const id = z.uuid().safeParse(rawId);
    if (!id.success) throw new BadRequestException('a report export id');
    const file = await this.service.runFile(request.principal?.tenantId ?? '', id.data);
    attachment(reply, REPORT_CONTENT_TYPE[file.format], file.fileName, file.body);
  }
}
