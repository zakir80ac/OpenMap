// REQ-UI-017 REQ-UI-023 — `analyticsEmbed`: the tenant-scoped Superset guest token and embedded id of one BI dashboard
// (the estate dashboard unless another is asked for), and `analyticsDashboards`, the dashboards there are (ADR-080).
import { Args, Query, Resolver } from '@nestjs/graphql';
import { ANALYTICS_DASHBOARDS, analyticsDashboardSchema, DEFAULT_ANALYTICS_DASHBOARD, type AnalyticsDashboardId } from '@openmap/contracts';
import { Roles } from '../auth/roles.decorator.js';
import { ROLES } from '../auth/roles.js';
import { parseInput } from '../common/validation.js';
import { TenantContext } from '../tenant/tenant.context.js';
import { AnalyticsService, type AnalyticsEmbedView } from './analytics.service.js';

@Resolver()
export class AnalyticsResolver {
  constructor(
    private readonly analytics: AnalyticsService,
    private readonly tenant: TenantContext,
  ) {}

  @Query('analyticsDashboards')
  @Roles(ROLES.analyst)
  analyticsDashboards(): readonly AnalyticsDashboardId[] {
    return ANALYTICS_DASHBOARDS;
  }

  @Query('analyticsEmbed')
  @Roles(ROLES.analyst)
  analyticsEmbed(@Args('dashboard') dashboard: unknown): Promise<AnalyticsEmbedView> {
    const id = parseInput(analyticsDashboardSchema.nullish(), dashboard, 'analytics dashboard') ?? DEFAULT_ANALYTICS_DASHBOARD;
    return this.analytics.embed(this.tenant.tenantId, id);
  }
}
