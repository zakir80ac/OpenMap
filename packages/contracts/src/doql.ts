// REQ-UI-022 (ADR-079) — DOQL: read-only SQL over the tenant's data. A tenant's queries run in ClickHouse as its own
// user, which can read only its own database (`doql_<tenant id without dashes>`) of the views below, each pinned to
// that tenant; ClickHouse enforces the isolation and the limits (constants DOQL), so the SQL itself is not parsed.
// The views and their columns are this contract; packages/db/src/doql.ts holds their definitions and the integration
// test holds the two together. Queries are run from the DOQL screen, GraphQL `runDoql` and REST `POST /api/v1/doql`,
// and may be saved by name for the tenant.
import { DOQL as LIMITS } from '@openmap/constants';
import { z } from 'zod';
import { csvField } from './import.js';

export interface DoqlColumn {
  name: string;
  /** The ClickHouse type, as DESCRIBE prints it. */
  type: string;
}

const UUID = 'UUID';
const TEXT = 'String';
const LOW = 'LowCardinality(String)';
const TIME = "DateTime64(3, 'UTC')";
const c = (name: string, type: string): DoqlColumn => ({ name, type });

export const DOQL_VIEW_NAMES = [
  'cis',
  'ci_history',
  'relationships',
  'metrics',
  'metrics_latest',
  'events',
  'discovery_runs',
  'service_health',
  'layer_counts_daily',
  'subnet_utilisation_daily',
  'power_by_rack_hourly',
] as const;
export type DoqlViewName = (typeof DOQL_VIEW_NAMES)[number];

/** Every view a tenant's DOQL user can read, with its columns in order. Descriptions are i18n keys `doql.view.<name>`. */
export const DOQL_VIEWS: Readonly<Record<DoqlViewName, readonly DoqlColumn[]>> = {
  cis: [
    c('ci_id', UUID), c('type', LOW), c('layer', LOW), c('lifecycle', LOW), c('name', TEXT), c('display_name', TEXT), c('identity_key', TEXT),
    c('attributes', TEXT), c('tags', 'Array(String)'), c('source_collector_id', LOW), c('observed_at', TIME), c('valid_from', TIME),
  ],
  ci_history: [
    c('ci_id', UUID), c('type', LOW), c('layer', LOW), c('lifecycle', LOW), c('name', TEXT), c('attributes', TEXT), c('valid_from', TIME),
    c('valid_to', "Nullable(DateTime64(3, 'UTC'))"),
  ],
  relationships: [c('relationship_id', UUID), c('type', LOW), c('from_ci_id', UUID), c('to_ci_id', UUID), c('attributes', TEXT), c('observed_at', TIME), c('valid_from', TIME)],
  metrics: [c('ci_id', UUID), c('metric', LOW), c('ts', TIME), c('value', 'Float64'), c('unit', LOW), c('labels', 'Map(LowCardinality(String), String)')],
  metrics_latest: [c('ci_id', UUID), c('metric', LOW), c('ts', TIME), c('value', 'Float64'), c('unit', LOW)],
  events: [c('event_id', UUID), c('type', LOW), c('source', LOW), c('subject', TEXT), c('time', TIME), c('data', TEXT)],
  discovery_runs: [
    c('run_id', UUID), c('job_id', UUID), c('collector_id', LOW), c('node_id', LOW), c('status', LOW), c('started_at', TIME), c('finished_at', TIME),
    c('targets_attempted', 'UInt32'), c('targets_reached', 'UInt32'), c('cis_emitted', 'UInt32'), c('relationships_emitted', 'UInt32'), c('duration_ms', 'UInt32'),
    c('error_count', 'UInt32'),
  ],
  service_health: [
    c('service_ci_id', UUID), c('health', LOW), c('score', 'Float32'), c('cause_ci_id', 'Nullable(UUID)'), c('sla_budget_remaining_minutes', 'Nullable(Float64)'), c('ts', TIME),
  ],
  layer_counts_daily: [c('day', 'Date'), c('layer', LOW), c('type', LOW), c('cis', 'UInt64'), c('versions', 'UInt64')],
  subnet_utilisation_daily: [c('day', 'Date'), c('subnet_ci_id', UUID), c('cidr', TEXT), c('utilisation_avg', 'Float64'), c('utilisation_max', 'Float64')],
  power_by_rack_hourly: [c('hour', "DateTime('UTC')"), c('rack_ci_id', UUID), c('watts_avg', 'Float64'), c('watts_max', 'Float64'), c('samples', 'UInt64')],
};

/** The tenant's DOQL database and user: `doql_` and the tenant id without dashes (a valid ClickHouse identifier). */
export function doqlIdentifier(tenantId: string): string {
  return LIMITS.prefix + z.uuid().parse(tenantId).replaceAll('-', '').toLowerCase();
}

/** The SQL a query runs: surrounding blanks and trailing semicolons removed (ClickHouse runs one statement). */
export function doqlStatement(sql: string): string {
  return sql.trim().replace(/;+\s*$/u, '').trim();
}

export type DoqlValue = string | number | boolean | null | DoqlValue[] | { [key: string]: DoqlValue };

export interface DoqlResult {
  columns: DoqlColumn[];
  rows: DoqlValue[][];
  /** Rows returned (at most DOQL.maxRows). */
  rowCount: number;
  /** True when the result had more rows than DOQL.maxRows and was cut. */
  truncated: boolean;
  elapsedMs: number;
  rowsRead: number;
}

export const doqlRunInputSchema = z.object({ sql: z.string().min(1).max(LIMITS.maxSqlLength) });

export const doqlQueryInputSchema = z.object({
  name: z.string().trim().min(1).max(LIMITS.maxNameLength),
  description: z.string().max(LIMITS.maxDescriptionLength).default(''),
  sql: z.string().trim().min(1).max(LIMITS.maxSqlLength),
});
export type DoqlQueryInput = z.input<typeof doqlQueryInputSchema>;
export type DoqlQueryValue = z.output<typeof doqlQueryInputSchema>;

/** REST `POST /doql`: SQL, or the name of a saved query of the tenant (exactly one). */
export const doqlRequestSchema = z
  .object({ sql: z.string().min(1).max(LIMITS.maxSqlLength).optional(), savedQuery: z.string().min(1).max(LIMITS.maxNameLength).optional() })
  .refine((r) => (r.sql === undefined) !== (r.savedQuery === undefined), { message: 'give either sql or savedQuery' });

const doqlValueSchema: z.ZodType<DoqlValue> = z.lazy(() => z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(doqlValueSchema), z.record(z.string(), doqlValueSchema)]));

export const doqlResultSchema = z.object({
  columns: z.array(z.object({ name: z.string(), type: z.string() })),
  rows: z.array(z.array(doqlValueSchema)),
  rowCount: z.number().int(),
  truncated: z.boolean(),
  elapsedMs: z.number(),
  rowsRead: z.number(),
});

function cellText(v: DoqlValue): string {
  if (v === null) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/** A DOQL result as CSV: the column names, then one line per row; arrays and maps as JSON. CRLF line ends. */
export function doqlCsv(result: Pick<DoqlResult, 'columns' | 'rows'>): string {
  const lines = [result.columns.map((col) => csvField(col.name)).join(',')];
  for (const row of result.rows) lines.push(row.map((v) => csvField(cellText(v))).join(','));
  return lines.join('\r\n') + '\r\n';
}
