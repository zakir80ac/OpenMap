// REQ-UI-022 (ADR-079) — REST v1 `POST /api/v1/doql`: a DOQL query given as SQL or as the name of one of the tenant's
// saved queries, run as the tenant's read-only ClickHouse user (DoqlService). Analysts and above; counted, timed and
// traced like every REST route (rest-route.ts).
import { Body, Controller, HttpCode, Post, Req } from '@nestjs/common';
import { REST_ROUTES, type DoqlResult } from '@openmap/contracts';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { ROLES } from '../auth/roles.js';
import { DoqlService } from '../doql/doql.service.js';
import { MetricsService } from '../metrics/metrics.service.js';
import { parse, runRoute, type BodyOf } from './rest-route.js';

@Controller('api/v1')
export class DoqlController {
  constructor(
    private readonly doql: DoqlService,
    private readonly metrics: MetricsService,
  ) {}

  @Post('doql')
  @HttpCode(REST_ROUTES.runDoql.status)
  @Roles(ROLES.analyst)
  runDoql(@Body() body: unknown, @Req() request: AuthenticatedRequest): Promise<DoqlResult> {
    return runRoute(this.metrics, 'runDoql', request, async (p) => {
      const b: BodyOf<'runDoql'> = parse(REST_ROUTES.runDoql.body, body, 'body');
      const sql = b.sql ?? (await this.doql.byName(p.tenantId, b.savedQuery ?? '')).sql;
      return this.doql.run(p.tenantId, sql, 'rest');
    });
  }
}
