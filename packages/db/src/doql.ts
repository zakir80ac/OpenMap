// REQ-UI-022 (ADR-079) — the DOQL views and the statements that give a tenant its DOQL database and user in ClickHouse.
// Each view is SQL SECURITY DEFINER over the analytics tables (clickhouse/0001_init.sql, 0003_metrics_latest.sql),
// filtered on the tenant's id, so the tenant's user needs no grant on the tables themselves. The user is read-only
// (readonly = 1 also forbids changing its settings), can read only its database, and carries the DOQL profile's
// limits. Every statement is idempotent: provisioning again re-applies the views, the profile and the password.
import { DOQL } from '@openmap/constants';
import { DOQL_VIEW_NAMES, DOQL_VIEWS, doqlIdentifier, type DoqlViewName } from '@openmap/contracts';

/** The SELECT behind each view, over `{source}` and filtered on `{tenant}` (both substituted by doqlStatements). */
const VIEW_SQL: Readonly<Record<DoqlViewName, string>> = {
  cis:
    'SELECT ci_id, type, layer, lifecycle, name, display_name, identity_key, attributes, tags, source_collector_id, observed_at, valid_from ' +
    'FROM {source}.ci_history FINAL WHERE tenant_id = {tenant} AND valid_to IS NULL',
  ci_history: 'SELECT ci_id, type, layer, lifecycle, name, attributes, valid_from, valid_to FROM {source}.ci_history FINAL WHERE tenant_id = {tenant}',
  relationships:
    'SELECT relationship_id, type, from_ci_id, to_ci_id, attributes, observed_at, valid_from FROM {source}.relationship_history FINAL ' +
    'WHERE tenant_id = {tenant} AND valid_to IS NULL',
  metrics: 'SELECT ci_id, metric, ts, value, unit, labels FROM {source}.metrics WHERE tenant_id = {tenant}',
  metrics_latest: 'SELECT ci_id, metric, ts, value, unit FROM {source}.metrics_latest FINAL WHERE tenant_id = {tenant}',
  events: 'SELECT event_id, type, source, subject, time, data FROM {source}.events FINAL WHERE tenant_id = {tenant}',
  discovery_runs:
    'SELECT run_id, job_id, collector_id, node_id, status, started_at, finished_at, targets_attempted, targets_reached, cis_emitted, ' +
    'relationships_emitted, duration_ms, error_count FROM {source}.discovery_runs FINAL WHERE tenant_id = {tenant}',
  service_health:
    'SELECT service_ci_id, health, score, cause_ci_id, sla_budget_remaining_minutes, ts FROM {source}.service_health_history WHERE tenant_id = {tenant}',
  layer_counts_daily:
    'SELECT day, layer, type, uniqMerge(cis) AS cis, countMerge(versions) AS versions FROM {source}.layer_counts_daily ' +
    'WHERE tenant_id = {tenant} GROUP BY day, layer, type',
  subnet_utilisation_daily:
    'SELECT day, subnet_ci_id, cidr, avgMerge(utilisation_avg) AS utilisation_avg, maxMerge(utilisation_max) AS utilisation_max ' +
    'FROM {source}.subnet_utilisation_daily WHERE tenant_id = {tenant} GROUP BY day, subnet_ci_id, cidr',
  power_by_rack_hourly:
    'SELECT hour, rack_ci_id, avgMerge(watts_avg) AS watts_avg, maxMerge(watts_max) AS watts_max, countMerge(samples) AS samples ' +
    'FROM {source}.power_by_rack_hourly WHERE tenant_id = {tenant} GROUP BY hour, rack_ci_id',
};

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function checked(value: string, pattern: RegExp, what: string): string {
  if (!pattern.test(value)) throw new Error('DOQL provisioning: not a valid ' + what + ': ' + value);
  return value;
}

export interface DoqlProvisioning {
  /** The analytics database the views read (CLICKHOUSE_DB). */
  source: string;
  /** The user the views run as (CLICKHOUSE_USER); it reads the analytics tables. */
  definer: string;
  tenantId: string;
  /** The tenant's DOQL password (never stored; derived by the API). */
  password: string;
}

function quote(s: string): string {
  return "'" + s.replaceAll('\\', '\\\\').replaceAll("'", "\\'") + "'";
}

/** The view names of the tenant's database, as they are created: the contract's, in order. */
export function doqlViewNames(): readonly DoqlViewName[] {
  return DOQL_VIEW_NAMES;
}

/** The ordered, idempotent statements that give a tenant its DOQL database, views, profile, user and grant. */
export function doqlStatements(p: DoqlProvisioning): string[] {
  const source = checked(p.source, IDENTIFIER, 'database name');
  const definer = checked(p.definer, IDENTIFIER, 'user name');
  const tenant = quote(checked(p.tenantId, UUID, 'tenant id'));
  const name = doqlIdentifier(p.tenantId);
  const profileSettings =
    'readonly = 1, max_execution_time = ' + String(DOQL.maxExecutionSeconds) +
    ', max_result_rows = ' + String(DOQL.maxRows + 1) + ", result_overflow_mode = 'break'" +
    ', max_memory_usage = ' + String(DOQL.maxMemoryBytes) +
    ', max_concurrent_queries_for_user = ' + String(DOQL.maxConcurrentQueries);
  const statements = ['CREATE DATABASE IF NOT EXISTS ' + name];
  for (const view of DOQL_VIEW_NAMES) {
    const select = VIEW_SQL[view].replaceAll('{source}', source).replaceAll('{tenant}', tenant);
    statements.push('CREATE OR REPLACE VIEW ' + name + '.' + view + ' DEFINER = ' + definer + ' SQL SECURITY DEFINER AS ' + select);
  }
  const password = quote(p.password);
  statements.push(
    'CREATE SETTINGS PROFILE IF NOT EXISTS ' + DOQL.profile + ' SETTINGS ' + profileSettings,
    'ALTER SETTINGS PROFILE ' + DOQL.profile + ' SETTINGS ' + profileSettings,
    'CREATE USER IF NOT EXISTS ' + name + ' IDENTIFIED WITH sha256_password BY ' + password + ' DEFAULT DATABASE ' + name + ' SETTINGS PROFILE ' + DOQL.profile,
    'ALTER USER ' + name + ' IDENTIFIED WITH sha256_password BY ' + password + ' DEFAULT DATABASE ' + name + ' SETTINGS PROFILE ' + DOQL.profile,
    'GRANT SELECT ON ' + name + '.* TO ' + name,
  );
  return statements;
}

/** The columns a view is meant to have (DOQL_VIEWS), for comparing with DESCRIBE. */
export function doqlExpectedColumns(view: DoqlViewName): ReadonlyArray<{ name: string; type: string }> {
  return DOQL_VIEWS[view];
}
