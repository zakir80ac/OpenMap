// REQ-UI-017 (ADR-012) REQ-UI-023 (ADR-080) — the BI dashboards the Analytics screen embeds from Superset (Insights+).
// Each is provisioned by the API, idempotently by slug, and embedded with a guest token whose row-level filter pins
// tenant_id, so every chart reads only the viewer's tenant. Titles and descriptions in the console are i18n keys
// `analytics.dashboard.<id>` and `analytics.dashboard.<id>.description`.
import { z } from 'zod';

export const ANALYTICS_DASHBOARDS = ['estate', 'inventory', 'capacity', 'services'] as const;
export type AnalyticsDashboardId = (typeof ANALYTICS_DASHBOARDS)[number];
export const analyticsDashboardSchema = z.enum(ANALYTICS_DASHBOARDS);
export const DEFAULT_ANALYTICS_DASHBOARD: AnalyticsDashboardId = 'estate';
