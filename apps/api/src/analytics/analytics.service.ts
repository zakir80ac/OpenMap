// REQ-UI-017 REQ-UI-023 — embedded Superset analytics (ADR-012, ADR-080 Insights+). On first use the service provisions
// the BI dashboards (estate, inventory, capacity, service health) through Superset's REST API — ClickHouse database,
// datasets, charts, dashboards, embedding, guest-role permissions — idempotently by name, then mints a short-lived guest
// token for the dashboard asked for, whose row-level-security clause pins tenant_id so the browser only ever sees its
// tenant's rows. Every dataset therefore exposes tenant_id. Superset credentials come from the environment; nothing is
// stored.
import { Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ANALYTICS } from '@openmap/constants';
import type { Env } from '@openmap/config';
import { ANALYTICS_DASHBOARDS, type AnalyticsDashboardId } from '@openmap/contracts';
import { withSpan } from '@openmap/telemetry';
import { TRACER_NAME } from '../metrics/graphql-metrics.hook.js';
import { ENV } from '../config/env.module.js';
import { MetricsService } from '../metrics/metrics.service.js';

export interface AnalyticsEmbedView {
  dashboard: AnalyticsDashboardId;
  supersetUrl: string;
  dashboardId: string;
  token: string;
  expiresInSeconds: number;
}

interface Session {
  accessToken: string;
  csrfToken: string;
  cookie: string;
}

interface ChartSpec {
  name: string;
  dataset: string;
  vizType: string;
  params: Record<string, unknown>;
  width: number;
}

interface DatasetSpec {
  name: string;
  /** Physical table name, or null for a virtual (SQL) dataset. */
  table: string | null;
  sql: string | null;
}

const UNFILTERED_TIME_RANGE = 'No filter';

export interface DashboardSpec {
  id: AnalyticsDashboardId;
  slug: string;
  title: string;
  charts: ChartSpec[];
}

const sqlMetric = (expression: string, label: string): Record<string, unknown> => ({ expressionType: 'SQL', sqlExpression: expression, label, hasCustomLabel: true, aggregate: null, column: null, optionName: 'metric_' + label.toLowerCase().replace(/\W+/g, '_') });
/** ADR-085: hours spent in a state (openmap_service_health.seconds), and the share of time a service was not down. */
const serviceHours = (): Record<string, unknown> => sqlMetric('SUM(seconds) / ' + String(ANALYTICS.secondsPerHour), 'Hours');
const hoursDown = (): Record<string, unknown> => sqlMetric("sumIf(seconds, health = 'down') / " + String(ANALYTICS.secondsPerHour), 'Hours down');
const availability = (): Record<string, unknown> =>
  sqlMetric(String(ANALYTICS.percentScale) + " * sumIf(seconds, health != 'down') / nullIf(sum(seconds), 0)", 'Availability %');
const timeFilter = (column: string): Record<string, unknown> => ({ clause: 'WHERE', expressionType: 'SIMPLE', subject: column, operator: 'TEMPORAL_RANGE', comparator: UNFILTERED_TIME_RANGE, filterOptionName: 'filter_' + column });

/** Datasets over the ClickHouse analytics tables (packages/db/clickhouse/0001_init.sql). Every one carries tenant_id. */
export function datasetSpecs(database: string): DatasetSpec[] {
  return [
    // ADR-085: the estate's size each day, by layer — every CI counted on each day from its first version to its retirement
    // (today while it is current), over the last ANALYTICS.estateHistoryDays. It used to count the CIs that got a new
    // version that day, which drew the synthetic estate's load day as one spike and nothing after.
    {
      name: 'openmap_layer_counts',
      table: null,
      sql:
        'SELECT tenant_id, day, layer, count() AS cis FROM (' +
        "SELECT tenant_id, layer, greatest(born, today() - " + String(ANALYTICS.estateHistoryDays) + ') AS first_day, gone FROM (' +
        'SELECT tenant_id, ci_id, argMax(layer, valid_from) AS layer, toDate(min(valid_from)) AS born, ' +
        'if(countIf(valid_to IS NULL) > 0, today(), toDate(max(valid_to))) AS gone FROM ' + database + '.ci_history FINAL GROUP BY tenant_id, ci_id)) ' +
        'ARRAY JOIN arrayMap(i -> addDays(first_day, i), range(toUInt32(greatest(dateDiff(\'day\', first_day, gone) + 1, 0)))) AS day ' +
        'GROUP BY tenant_id, day, layer',
    },
    { name: 'discovery_runs', table: 'discovery_runs', sql: null },
    { name: 'service_health_history', table: 'service_health_history', sql: null },
    { name: 'audit_log', table: 'audit_log', sql: null },
    { name: 'events', table: 'events', sql: null },
    // REQ-UI-023 (ADR-080): the Insights+ datasets. Each SELECT names tenant_id, the column the guest token filters.
    {
      name: 'openmap_ci_current',
      table: null,
      sql: 'SELECT tenant_id, ci_id, type, layer, lifecycle, name, source_collector_id, observed_at FROM ' + database + '.ci_history FINAL WHERE valid_to IS NULL',
    },
    {
      name: 'openmap_subnet_utilisation',
      table: null,
      sql:
        'SELECT tenant_id, day, subnet_ci_id, cidr, avgMerge(utilisation_avg) AS utilisation_avg, maxMerge(utilisation_max) AS utilisation_max FROM ' +
        database + '.subnet_utilisation_daily GROUP BY tenant_id, day, subnet_ci_id, cidr',
    },
    {
      name: 'openmap_rack_power',
      table: null,
      sql: "SELECT tenant_id, ts, labels['rack'] AS rack, labels['pdu'] AS pdu, value AS watts FROM " + database + ".metrics WHERE metric = 'dcim.power.watts' AND labels['rack'] != ''",
    },
    {
      name: 'openmap_host_cpu',
      table: null,
      sql:
        'SELECT m.tenant_id AS tenant_id, m.ts AS ts, m.value AS utilisation, h.name AS host FROM ' + database + '.metrics AS m ' +
        'LEFT JOIN (SELECT tenant_id, ci_id, argMax(name, valid_from) AS name FROM ' + database + ".ci_history WHERE type = 'host' GROUP BY tenant_id, ci_id) AS h " +
        "ON h.tenant_id = m.tenant_id AND h.ci_id = m.ci_id WHERE m.metric = 'host.cpu.utilisation_percent'",
    },
    // ADR-085: the time each service spent in each health state, one row per state and UTC day it covers: a state lasts
    // until the service's next change (or until now) and is cut at midnight, so `ts` is when that day's piece began and
    // `seconds` how long it lasted. The charts add up time — hours per day, availability, hours down — not change records.
    {
      name: 'openmap_service_health',
      table: null,
      sql:
        'SELECT h.tenant_id AS tenant_id, greatest(h.ts, h.day_start) AS ts, h.health AS health, h.score AS score, h.sla_budget_remaining_minutes AS sla_budget_remaining_minutes, ' +
        "dateDiff('second', greatest(h.ts, h.day_start), least(h.until, h.day_start + toIntervalDay(1))) AS seconds, s.name AS service FROM (" +
        "SELECT *, toDateTime64(toStartOfDay(ts), 3, 'UTC') + toIntervalDay(i) AS day_start FROM (" +
        'SELECT tenant_id, service_ci_id, health, score, sla_budget_remaining_minutes, ts, ' +
        "leadInFrame(ts, 1, now64(3, 'UTC')) OVER (PARTITION BY tenant_id, service_ci_id ORDER BY ts ASC ROWS BETWEEN CURRENT ROW AND 1 FOLLOWING) AS until FROM " +
        database + ".service_health_history) ARRAY JOIN range(toUInt32(dateDiff('day', toDate(ts), toDate(until)) + 1)) AS i) AS h " +
        'LEFT JOIN (SELECT tenant_id, ci_id, argMax(name, valid_from) AS name FROM ' + database +
        ".ci_history WHERE type = 'business_service' GROUP BY tenant_id, ci_id) AS s ON s.tenant_id = h.tenant_id AND s.ci_id = h.service_ci_id",
    },
  ];
}

/** The estate dashboard's charts, left to right, row by row (widths sum to the grid per row). */
export function chartSpecs(): ChartSpec[] {
  const half = ANALYTICS.gridColumns / ANALYTICS.chartsPerWideRow;
  const third = ANALYTICS.gridColumns / ANALYTICS.chartsPerNarrowRow;
  return [
    { name: 'CIs by layer over time', dataset: 'openmap_layer_counts', vizType: 'echarts_area', width: half, params: { ...lineParams('day', 'P1D', sqlMetric('SUM(cis)', 'CIs'), ['layer']), limit: null, stack: 'Stack' } },
    // ADR-085: the runs reach ClickHouse from the reconciler (apps/reconciler/src/worker/discovery-runs.ts).
    { name: 'Discovery runs by outcome', dataset: 'discovery_runs', vizType: 'echarts_timeseries_bar', width: half, params: { ...lineParams('started_at', 'P1D', sqlMetric('COUNT(*)', 'Runs'), ['status']), limit: null, stack: 'Stack' } },
    { name: 'Service health states', dataset: 'openmap_service_health', vizType: 'echarts_timeseries_bar', width: third, params: { ...lineParams('ts', 'P1D', serviceHours(), ['health']), limit: null, stack: 'Stack' } },
    { name: 'Top audit actions', dataset: 'audit_log', vizType: 'table', width: third, params: { ...tableParams(['action'], sqlMetric('COUNT(*)', 'Entries'), 'at'), row_limit: ANALYTICS.topSeries } },
    { name: 'Events by type', dataset: 'events', vizType: 'echarts_timeseries_bar', width: third, params: { ...lineParams('time', 'P1D', sqlMetric('COUNT(*)', 'Events'), ['type']), stack: 'Stack' } },
  ];
}

const tableParams = (groupby: string[], metric: Record<string, unknown>, timeColumn: string | null, ascending = false): Record<string, unknown> => ({
  query_mode: 'aggregate',
  groupby,
  metrics: [metric],
  timeseries_limit_metric: metric,
  order_desc: !ascending,
  adhoc_filters: timeColumn === null ? [] : [timeFilter(timeColumn)],
  row_limit: ANALYTICS.topRows,
  table_timestamp_format: 'smart_date',
  show_cell_bars: true,
  color_scheme: ANALYTICS.colorScheme,
});

const pieParams = (groupby: string, metric: Record<string, unknown>): Record<string, unknown> => ({
  metric,
  groupby: [groupby],
  adhoc_filters: [],
  show_labels: true,
  label_type: 'key_percent',
  labels_outside: true,
  label_line: true,
  donut: true,
  // ADR-085: the labels name the slices; Superset 4.1 draws ECharts legend text in a fixed dark grey the theme cannot reach.
  show_legend: false,
  color_scheme: ANALYTICS.colorScheme,
  row_limit: ANALYTICS.chartRowLimit,
});

const lineParams = (x: string, grain: string, metric: Record<string, unknown>, groupby: string[]): Record<string, unknown> => ({
  x_axis: x,
  time_grain_sqla: grain,
  metrics: [metric],
  groupby,
  limit: groupby.length === 0 ? null : ANALYTICS.topSeries,
  timeseries_limit_metric: metric,
  order_desc: true,
  adhoc_filters: [timeFilter(x)],
  show_legend: groupby.length > 0,
  legendOrientation: 'top',
  x_axis_time_format: 'smart_date',
  y_axis_format: 'SMART_NUMBER',
  color_scheme: ANALYTICS.colorScheme,
  row_limit: ANALYTICS.chartRowLimit,
});

/** REQ-UI-023 (ADR-080): every embedded dashboard, the estate one first (the Analytics screen's default). */
export function dashboardSpecs(): DashboardSpec[] {
  const half = ANALYTICS.gridColumns / ANALYTICS.chartsPerWideRow;
  const third = ANALYTICS.gridColumns / ANALYTICS.chartsPerNarrowRow;
  const cis = sqlMetric('COUNT(*)', 'CIs');
  const specs: Record<AnalyticsDashboardId, DashboardSpec> = {
    estate: { id: 'estate', slug: ANALYTICS.dashboardSlug, title: ANALYTICS.dashboardTitle, charts: chartSpecs() },
    inventory: {
      id: 'inventory',
      ...ANALYTICS.dashboards.inventory,
      charts: [
        { name: 'Configuration items', dataset: 'openmap_ci_current', vizType: 'big_number_total', width: third, params: { metric: cis, adhoc_filters: [], subheader: '', y_axis_format: 'SMART_NUMBER' } },
        { name: 'CIs by layer', dataset: 'openmap_ci_current', vizType: 'pie', width: third, params: pieParams('layer', cis) },
        { name: 'CIs by lifecycle', dataset: 'openmap_ci_current', vizType: 'pie', width: third, params: pieParams('lifecycle', cis) },
        { name: 'CIs by layer and type', dataset: 'openmap_ci_current', vizType: 'table', width: half, params: tableParams(['layer', 'type'], cis, null) },
        { name: 'CIs by discovering collector', dataset: 'openmap_ci_current', vizType: 'table', width: half, params: tableParams(['source_collector_id'], cis, null) },
      ],
    },
    capacity: {
      id: 'capacity',
      ...ANALYTICS.dashboards.capacity,
      charts: [
        { name: 'Subnet utilisation, daily peak', dataset: 'openmap_subnet_utilisation', vizType: 'echarts_timeseries_line', width: half, params: lineParams('day', 'P1D', sqlMetric('MAX(utilisation_max)', 'Peak %'), ['cidr']) },
        { name: 'Busiest subnets', dataset: 'openmap_subnet_utilisation', vizType: 'table', width: half, params: tableParams(['cidr'], sqlMetric('MAX(utilisation_max)', 'Peak %'), 'day') },
        { name: 'Rack draw, hourly peak', dataset: 'openmap_rack_power', vizType: 'echarts_timeseries_line', width: half, params: lineParams('ts', 'PT1H', sqlMetric('MAX(watts)', 'Peak W'), ['rack']) },
        { name: 'Racks by peak draw', dataset: 'openmap_rack_power', vizType: 'table', width: half, params: tableParams(['rack'], sqlMetric('MAX(watts)', 'Peak W'), 'ts') },
        { name: 'Host CPU, hourly average', dataset: 'openmap_host_cpu', vizType: 'echarts_timeseries_line', width: half, params: lineParams('ts', 'PT1H', sqlMetric('AVG(utilisation)', 'CPU %'), []) },
        { name: 'Busiest hosts by CPU', dataset: 'openmap_host_cpu', vizType: 'table', width: half, params: tableParams(['host'], sqlMetric('AVG(utilisation)', 'CPU %'), 'ts') },
      ],
    },
    services: {
      id: 'services',
      ...ANALYTICS.dashboards.services,
      charts: [
        // ADR-085: time in each state, not change records. The SLA budget left is the SLA screen's (an SLA is assigned per
        // service and the health history carries no budget), so the ranking here is availability and hours down.
        { name: 'Service health over time', dataset: 'openmap_service_health', vizType: 'echarts_timeseries_bar', width: half, params: { ...lineParams('ts', 'P1D', serviceHours(), ['health']), limit: null, stack: 'Stack' } },
        { name: 'Services by availability', dataset: 'openmap_service_health', vizType: 'table', width: half, params: tableParams(['service'], availability(), 'ts', true) },
        { name: 'Time in each health state', dataset: 'openmap_service_health', vizType: 'pie', width: half, params: pieParams('health', serviceHours()) },
        { name: 'Services by hours down', dataset: 'openmap_service_health', vizType: 'table', width: half, params: tableParams(['service'], hoursDown(), 'ts') },
      ],
    },
  };
  return ANALYTICS_DASHBOARDS.map((id) => specs[id]);
}

/** Superset v2 dashboard layout: one ROW per group of charts whose widths fill the grid. */
export function positionJson(charts: ReadonlyArray<{ id: number; name: string; width: number }>): Record<string, unknown> {
  const layout: Record<string, unknown> = {
    DASHBOARD_VERSION_KEY: 'v2',
    ROOT_ID: { type: 'ROOT', id: 'ROOT_ID', children: ['GRID_ID'] },
    GRID_ID: { type: 'GRID', id: 'GRID_ID', children: [] as string[], parents: ['ROOT_ID'] },
  };
  const rows: string[] = [];
  let rowIndex = 0;
  let used = 0;
  let currentRow = '';
  for (const chart of charts) {
    if (currentRow === '' || used + chart.width > ANALYTICS.gridColumns) {
      rowIndex += 1;
      currentRow = 'ROW-' + String(rowIndex);
      rows.push(currentRow);
      layout[currentRow] = { type: 'ROW', id: currentRow, children: [] as string[], parents: ['ROOT_ID', 'GRID_ID'], meta: { background: 'BACKGROUND_TRANSPARENT' } };
      used = 0;
    }
    const chartKey = 'CHART-' + String(chart.id);
    (layout[currentRow] as { children: string[] }).children.push(chartKey);
    layout[chartKey] = { type: 'CHART', id: chartKey, children: [], parents: ['ROOT_ID', 'GRID_ID', currentRow], meta: { chartId: chart.id, width: chart.width, height: ANALYTICS.chartHeight, sliceName: chart.name } };
    used += chart.width;
  }
  (layout['GRID_ID'] as { children: string[] }).children = rows;
  return layout;
}

/**
 * The Horizon surfaces inside the embedded dashboard (REQ-UI-031, ADR-020): the dashboard's own CSS, applied by
 * Superset to the grid, the chart cards, legends, axes and tooltips. Colours mirror packages/ui tokens (ground,
 * surfaces, text); charts take their series colours from ANALYTICS.colorScheme.
 */
export function dashboardCss(): string {
  const { ground, surface, border, text, muted, accent } = ANALYTICS.theme;
  return [
    'body, .dashboard, .dashboard-content, .grid-container, .dashboard-component-tabs, .dashboard-header { background: ' + ground + ' !important; color: ' + text + ' !important; }',
    '.dashboard-component-chart-holder, .chart-container, .dashboard-component-chart-holder .chart-container { background: ' + surface + ' !important; border: 1px solid ' + border + ' !important; border-radius: ' + String(ANALYTICS.theme.cardRadiusPx) + 'px !important; box-shadow: ' + ANALYTICS.theme.cardShadow + ' !important; }',
    '.dashboard-component-chart-holder .header-title a, .dashboard-component-chart-holder .header-title, .editable-title, .header-controls, .dashboard-header .editable-title input { color: ' + text + ' !important; font-family: ' + ANALYTICS.theme.fontFamily + ' !important; }',
    '.dashboard-component-header, .dashboard-header, .dashboard-component-tabs .nav-tabs { background: transparent !important; border-color: ' + border + ' !important; }',
    '.dashboard-filters-panel, .dashboard-filter-bar, .filter-bar, .ant-collapse, .ant-collapse-content, .ant-collapse-item, .ant-select-selector, .ant-input { background: ' + surface + ' !important; color: ' + text + ' !important; border-color: ' + border + ' !important; }',
    '.dashboard-component-chart-holder .slice_container, .dashboard-component-chart-holder .chart-container { color: ' + text + ' !important; }',
    // REQ-UI-023: the big-number chart's figure and subheader (Insights+ inventory total).
    '.superset-legacy-chart-big-number .header-line, .superset-legacy-chart-big-number .subheader-line, .big_number .header-line { color: ' + text + ' !important; }',
    '.echarts-for-react text, .echarts-for-react tspan { fill: ' + muted + ' !important; }',
    'svg .axis text, svg .legend text, svg .tick text, .nvtooltip, .chart-tooltip { fill: ' + muted + ' !important; color: ' + text + ' !important; }',
    '.ant-tooltip-inner, .echarts-tooltip, div[style*="background-color: rgb(255, 255, 255)"] { background: ' + surface + ' !important; color: ' + text + ' !important; border: 1px solid ' + border + ' !important; }',
    '.dashboard-component-chart-holder:hover { border-color: ' + ANALYTICS.theme.hoverBorder + ' !important; }',
    'a, .ant-btn-link { color: ' + accent + ' !important; }',
    '.ant-table, .ant-table-thead > tr > th, .ant-table-tbody > tr > td, .table > thead > tr > th, .table > tbody > tr > td { background: transparent !important; color: ' + text + ' !important; border-color: ' + border + ' !important; }',
    // ADR-085: the table plugin's light row stripe and grey cell bars, on the dark card.
    '.superset-chart-table tbody tr, .superset-chart-table table.table-striped > tbody > tr:nth-of-type(odd) { background: transparent !important; }',
    '.superset-chart-table table.table-striped > tbody > tr:nth-of-type(odd) > td { background: ' + ANALYTICS.theme.stripe + ' !important; }',
    '.superset-chart-table .cell-bar { background: ' + ANALYTICS.theme.cellBar + ' !important; }',
    '.grid-row.background--white, .dashboard-component.dashboard-component-row, .dashboard-component-row { background: transparent !important; }',
    '.resize-drag-handle, .dragdroppable { border-color: ' + border + ' !important; }',
  ].join('\n');
}

/**
 * ClickHouse SQLAlchemy URI for Superset, from the API's own ClickHouse settings (same host the API reaches). Over https
 * (ADR-068) clickhouse-connect verifies the server against the internal services CA, at the same path in Superset's
 * container as in the API's.
 */
export function clickhouseUri(env: Pick<Env, 'CLICKHOUSE_URL' | 'CLICKHOUSE_USER' | 'CLICKHOUSE_PASSWORD' | 'CLICKHOUSE_DB' | 'SERVICE_CA_PATH'>): string {
  const url = new URL(env.CLICKHOUSE_URL);
  const secure = url.protocol === 'https:';
  const tls = secure ? '?secure=true&verify=true' + (env.SERVICE_CA_PATH === undefined ? '' : '&ca_cert=' + encodeURIComponent(env.SERVICE_CA_PATH)) : '';
  return 'clickhousedb://' + encodeURIComponent(env.CLICKHOUSE_USER) + ':' + encodeURIComponent(env.CLICKHOUSE_PASSWORD) + '@' + url.hostname + (url.port ? ':' + url.port : '') + '/' + env.CLICKHOUSE_DB + tls;
}

function risonFilter(column: string, value: string): string {
  return 'q=(filters:!((col:' + column + ",opr:eq,value:'" + value.replace(/'/g, "!'") + "')))";
}

@Injectable()
export class AnalyticsService {
  private provisioned: Promise<ReadonlyMap<AnalyticsDashboardId, string>> | null = null;

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly metrics: MetricsService,
  ) {}

  /** A guest token for the tenant and one dashboard, plus everything the browser needs to embed it. */
  async embed(tenantId: string, dashboard: AnalyticsDashboardId): Promise<AnalyticsEmbedView> {
    return withSpan(TRACER_NAME, 'analytics.embed', { 'openmap.tenant': tenantId, 'openmap.analytics.dashboard': dashboard }, async () => {
      const dashboardId = await this.dashboardId(dashboard);
      const session = await this.login();
      const result = await this.call<{ token: string }>(session, 'POST', '/api/v1/security/guest_token/', {
        user: { username: 'openmap-' + tenantId, first_name: ANALYTICS.guestFirstName, last_name: ANALYTICS.guestLastName },
        resources: [{ type: 'dashboard', id: dashboardId }],
        rls: [{ clause: "tenant_id = '" + tenantId + "'" }],
      });
      this.metrics.analyticsTokens.inc();
      this.metrics.analyticsDashboardViews.inc({ dashboard });
      return { dashboard, supersetUrl: this.env.PUBLIC_SUPERSET_URL.replace(/\/$/, ''), dashboardId, token: result.token, expiresInSeconds: ANALYTICS.guestTokenSeconds };
    });
  }

  /** A dashboard's embedded uuid, provisioning every dashboard on first call; a failed provisioning is retried next call. */
  async dashboardId(dashboard: AnalyticsDashboardId): Promise<string> {
    const ids = await this.dashboardIds();
    const id = ids.get(dashboard);
    if (id === undefined) throw new ServiceUnavailableException('analytics dashboard ' + dashboard + ' was not provisioned');
    return id;
  }

  private dashboardIds(): Promise<ReadonlyMap<AnalyticsDashboardId, string>> {
    if (this.provisioned === null) {
      this.provisioned = this.provision().catch((err: unknown) => {
        this.provisioned = null;
        throw err;
      });
    }
    return this.provisioned;
  }

  private async provision(): Promise<ReadonlyMap<AnalyticsDashboardId, string>> {
    const session = await this.login();
    const databaseId = await this.ensureDatabase(session);
    const datasetIds = new Map<string, number>();
    for (const spec of datasetSpecs(this.env.CLICKHOUSE_DB)) datasetIds.set(spec.name, await this.ensureDataset(session, databaseId, spec));
    await this.ensureGuestRole(session);
    const embedded = new Map<AnalyticsDashboardId, string>();
    for (const board of dashboardSpecs()) {
      const dashboard = await this.ensureDashboard(session, board);
      const charts: Array<{ id: number; name: string; width: number }> = [];
      for (const spec of board.charts) {
        const datasetId = datasetIds.get(spec.dataset);
        if (datasetId === undefined) throw new Error('chart ' + spec.name + ' references unknown dataset ' + spec.dataset);
        charts.push({ id: await this.ensureChart(session, dashboard.id, datasetId, spec), name: spec.name, width: spec.width });
      }
      await this.detachOthers(session, dashboard.id, new Set(charts.map((c) => c.id)));
      await this.call(session, 'PUT', '/api/v1/dashboard/' + String(dashboard.id), { position_json: JSON.stringify(positionJson(charts)), published: true, css: dashboardCss(), json_metadata: JSON.stringify({ color_scheme: ANALYTICS.colorScheme, refresh_frequency: 0, expanded_slices: {}, label_colors: {} }) });
      embedded.set(board.id, await this.ensureEmbedded(session, dashboard.id));
    }
    return embedded;
  }

  private async login(): Promise<Session> {
    const base = this.env.SUPERSET_URL.replace(/\/$/, '');
    let loginRes: Response;
    try {
      loginRes = await fetch(base + '/api/v1/security/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: this.env.SUPERSET_ADMIN_USER, password: this.env.SUPERSET_ADMIN_PASSWORD, provider: 'db', refresh: true }), signal: AbortSignal.timeout(ANALYTICS.requestTimeoutMs) });
    } catch (err) {
      throw new ServiceUnavailableException('Superset is not reachable at SUPERSET_URL: ' + (err instanceof Error ? err.message : String(err)));
    }
    if (!loginRes.ok) throw new ServiceUnavailableException('Superset login failed: HTTP ' + String(loginRes.status));
    const { access_token: accessToken } = (await loginRes.json()) as { access_token: string };
    // Superset keeps CSRF on for its UI; API writes need the token and the session cookie it is bound to.
    const csrfRes = await fetch(base + '/api/v1/security/csrf_token/', { headers: { authorization: 'Bearer ' + accessToken }, signal: AbortSignal.timeout(ANALYTICS.requestTimeoutMs) });
    if (!csrfRes.ok) throw new ServiceUnavailableException('Superset CSRF token failed: HTTP ' + String(csrfRes.status));
    const { result: csrfToken } = (await csrfRes.json()) as { result: string };
    const cookie = (csrfRes.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0] ?? '').filter(Boolean).join('; ');
    return { accessToken, csrfToken, cookie };
  }

  private async call<T>(session: Session, method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<T> {
    const base = this.env.SUPERSET_URL.replace(/\/$/, '');
    const headers: Record<string, string> = { authorization: 'Bearer ' + session.accessToken, accept: 'application/json', 'x-csrftoken': session.csrfToken, referer: base + '/' };
    if (session.cookie) headers['cookie'] = session.cookie;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const init: RequestInit = { method, headers, signal: AbortSignal.timeout(ANALYTICS.requestTimeoutMs) };
    if (body !== undefined) init.body = JSON.stringify(body);
    const res = await fetch(base + path, init);
    const text = await res.text();
    if (!res.ok) throw new ServiceUnavailableException('Superset ' + method + ' ' + path + ' failed: HTTP ' + String(res.status) + ' ' + text.slice(0, ANALYTICS.errorExcerptChars));
    return (text === '' ? {} : JSON.parse(text)) as T;
  }

  private async findOne(session: Session, path: string, column: string, value: string): Promise<{ id: number } | null> {
    const list = await this.call<{ result: Array<{ id: number }> }>(session, 'GET', path + '?' + risonFilter(column, value));
    return list.result[0] ?? null;
  }

  private async ensureDatabase(session: Session): Promise<number> {
    const existing = await this.findOne(session, '/api/v1/database/', 'database_name', ANALYTICS.databaseName);
    if (existing) {
      // Kept in step with the API's settings, so a change of host, credentials or TLS reaches Superset too.
      await this.call(session, 'PUT', '/api/v1/database/' + String(existing.id), { sqlalchemy_uri: clickhouseUri(this.env) });
      return existing.id;
    }
    const created = await this.call<{ id: number }>(session, 'POST', '/api/v1/database/', { database_name: ANALYTICS.databaseName, sqlalchemy_uri: clickhouseUri(this.env), expose_in_sqllab: false, allow_ctas: false, allow_cvas: false, allow_dml: false });
    return created.id;
  }

  private async ensureDataset(session: Session, databaseId: number, spec: DatasetSpec): Promise<number> {
    const existing = await this.findOne(session, '/api/v1/dataset/', 'table_name', spec.name);
    if (existing) {
      // ADR-085: a virtual dataset follows its spec's SQL, and its columns are re-read from it, so a changed query reaches
      // an installation provisioned before the change.
      if (spec.sql !== null) {
        await this.call(session, 'PUT', '/api/v1/dataset/' + String(existing.id), { sql: spec.sql });
        await this.call(session, 'PUT', '/api/v1/dataset/' + String(existing.id) + '/refresh');
      }
      return existing.id;
    }
    const body: Record<string, unknown> = { database: databaseId, schema: this.env.CLICKHOUSE_DB, table_name: spec.name };
    if (spec.sql !== null) body['sql'] = spec.sql;
    const created = await this.call<{ id: number }>(session, 'POST', '/api/v1/dataset/', body);
    return created.id;
  }

  private async ensureDashboard(session: Session, board: DashboardSpec): Promise<{ id: number }> {
    const existing = await this.findOne(session, '/api/v1/dashboard/', 'slug', board.slug);
    if (existing) return existing;
    const created = await this.call<{ id: number }>(session, 'POST', '/api/v1/dashboard/', { dashboard_title: board.title, slug: board.slug, published: true });
    return { id: created.id };
  }

  private async ensureChart(session: Session, dashboardId: number, datasetId: number, spec: ChartSpec): Promise<number> {
    const params = JSON.stringify({ ...spec.params, datasource: String(datasetId) + '__table', viz_type: spec.vizType });
    const existing = await this.findOne(session, '/api/v1/chart/', 'slice_name', spec.name);
    if (existing) {
      await this.call(session, 'PUT', '/api/v1/chart/' + String(existing.id), { params, dashboards: [dashboardId], datasource_id: datasetId, datasource_type: 'table', viz_type: spec.vizType });
      return existing.id;
    }
    const created = await this.call<{ id: number }>(session, 'POST', '/api/v1/chart/', { slice_name: spec.name, viz_type: spec.vizType, datasource_id: datasetId, datasource_type: 'table', params, dashboards: [dashboardId] });
    return created.id;
  }

  /**
   * ADR-085: a chart on the dashboard that its spec no longer names (renamed or dropped) is taken off it; Superset would
   * otherwise append it below the layout.
   */
  private async detachOthers(session: Session, dashboardId: number, keep: ReadonlySet<number>): Promise<void> {
    const onBoard = await this.call<{ result: Array<{ id: number }> }>(session, 'GET', '/api/v1/dashboard/' + String(dashboardId) + '/charts');
    for (const chart of onBoard.result) {
      if (!keep.has(chart.id)) await this.call(session, 'PUT', '/api/v1/chart/' + String(chart.id), { dashboards: [] });
    }
  }

  /** The guest role Superset assigns embedded viewers (GUEST_ROLE_NAME) exists and carries the template role's permissions. */
  private async ensureGuestRole(session: Session): Promise<void> {
    const template = await this.findOne(session, '/api/v1/security/roles/', 'name', ANALYTICS.templateRole);
    if (!template) throw new ServiceUnavailableException('Superset role ' + ANALYTICS.templateRole + ' is missing');
    const guest = (await this.findOne(session, '/api/v1/security/roles/', 'name', ANALYTICS.guestRole)) ?? (await this.call<{ id: number }>(session, 'POST', '/api/v1/security/roles/', { name: ANALYTICS.guestRole }));
    const current = await this.call<{ result: Array<{ id: number }> }>(session, 'GET', '/api/v1/security/roles/' + String(guest.id) + '/permissions/');
    if (current.result.length > 0) return;
    const wanted = await this.call<{ result: Array<{ id: number }> }>(session, 'GET', '/api/v1/security/roles/' + String(template.id) + '/permissions/');
    await this.call(session, 'POST', '/api/v1/security/roles/' + String(guest.id) + '/permissions', { permission_view_menu_ids: wanted.result.map((p) => p.id) });
  }

  private async ensureEmbedded(session: Session, dashboardId: number): Promise<string> {
    const base = this.env.SUPERSET_URL.replace(/\/$/, '');
    const res = await fetch(base + '/api/v1/dashboard/' + String(dashboardId) + '/embedded', { headers: { authorization: 'Bearer ' + session.accessToken }, signal: AbortSignal.timeout(ANALYTICS.requestTimeoutMs) });
    if (res.ok) {
      const { result } = (await res.json()) as { result: { uuid: string } };
      return result.uuid;
    }
    const created = await this.call<{ result: { uuid: string } }>(session, 'POST', '/api/v1/dashboard/' + String(dashboardId) + '/embedded', { allowed_domains: [] });
    return created.result.uuid;
  }
}
