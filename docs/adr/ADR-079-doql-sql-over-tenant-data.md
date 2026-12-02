# ADR-079 — DOQL: read-only SQL over the tenant's data, isolated by ClickHouse

Status: Accepted · Date: 2026-12-02 · Tracker: REQ-UI-022

## Context

Device42's DOQL lets an estate owner write SQL against documented views of the CMDB, save the queries and call them
from the API. CAPABILITY-MAP.md maps it to "Superset SQL Lab over ClickHouse views; GraphQL".

Superset's SQL Lab cannot serve this as it stands:
- The console embeds Superset with guest tokens (REQ-UI-017, ADR-012), and a guest token cannot open SQL Lab.
- Superset's row-level security applies to datasets. A raw SQL Lab query bypasses it, so tenants on one Superset would
  read each other's rows.
- Giving every tenant user a Superset account and database connection would make Superset the security boundary for
  arbitrary SQL. That is a product we do not control, outside the console's roles.

Letting the API parse the SQL and allow some of it is the other common approach. A parser is a large surface
(functions, settings clauses, table functions, subqueries), and one missed construct leaks every tenant.

## Decision

- **ClickHouse is the boundary.** Each tenant gets its own database `doql_<tenant id without dashes>` holding the DOQL
  views, and its own user of the same name:
  - **Views.** Each view is `SQL SECURITY DEFINER`, run as the service user, over the analytics tables, filtered on
    the tenant's literal id.
  - **User.** It can `SELECT` only from that database (`DEFAULT DATABASE` is the same).
  - **Profile.** It carries `openmap_doql`: `readonly = 1`, which forbids writes and DDL and also forbids changing any
    setting, including in a `SETTINGS` clause. Plus `max_execution_time`, `max_memory_usage`,
    `max_result_rows` with `result_overflow_mode = 'break'`, and `max_concurrent_queries_for_user` (constants DOQL).
  - Table functions (`url`, `file`, `remote`) need grants the user does not have. The query log and the analytics
    tables are not granted. `system.tables` shows only its own views.
  - The API does not parse the SQL. It runs one statement (trailing semicolons dropped) as the tenant's user.
- **Provisioning is idempotent and lazy.** The API runs `packages/db/src/doql.ts`'s statements the first time a tenant
  queries in a process: `CREATE DATABASE IF NOT EXISTS`, `CREATE OR REPLACE VIEW`, the profile and user created if
  missing and then altered. A deploy that adds a view or changes a limit reaches every tenant on its next query.
- **No stored secret.** The tenant user's password is HMAC-SHA256 of `openmap-doql:<tenant>` under
  `CLICKHOUSE_PASSWORD`. Rotating the service password rotates every DOQL password at the next provisioning.
- **The views are a contract.** `packages/contracts/src/doql.ts` lists them and their columns and ClickHouse types.
  The integration test compares `DESCRIBE` of every view with it. The views:
  - `cis`, `ci_history` and `relationships` (current and history, attributes as JSON);
  - `metrics` and `metrics_latest`;
  - `events` and `discovery_runs`;
  - `service_health`;
  - `layer_counts_daily`, `subnet_utilisation_daily` and `power_by_rack_hourly` (the rollups, merged).
- **Saved queries** live in Postgres (`doql_queries`, migration 0054), unique by name per tenant. Saving and deleting
  are audited (`doql.query.saved`, `doql.query.deleted`).
- **Surfaces.**
  - The DOQL screen (Insight): views and columns, an editor, a virtualised result grid, CSV download, saved queries.
  - GraphQL 1.50.0: `doqlSchema`, `runDoql`, `doqlQueries`, `saveDoqlQuery`, `deleteDoqlQuery`.
  - REST 1.3.0: `POST /api/v1/doql`, with SQL or a saved query's name.
  - Running needs the analyst role; saving and deleting need operator.
- **Observability.** A `doql.run` span. `openmap_doql_queries_total{source,status}`, where status is ok, rejected (ClickHouse
  refused the query; its message is returned as a bad request) or error. Provisioning statements are counted under
  `clickhouse.doql.provision`.

## Consequences

- DOQL reads the analytics projections, not Postgres. CIs of every layer (IPAM subnets, DCIM racks and PDUs, software,
  services) are there with their attributes. Postgres-only registers (asset finance, contracts) are not, until they
  are projected.
- Each tenant adds one database, about a dozen views and one user to ClickHouse. That is cheap at the tenant counts
  OpenMap targets.
- The API's ClickHouse user needs access management (`CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1`). Compose and Helm
  already set it.
- `FINAL` keeps the current-state views exact on the ReplacingMergeTree tables, at some cost on very large tenants.
  The time and memory limits bound it.

## Alternatives considered

- **Superset SQL Lab per tenant.** Rejected above: no row-level security in SQL Lab, and a second identity system.
- **SQL parsing and an allow-list in the API.** Rejected: a large surface where one gap is a cross-tenant leak.
- **Row policies on the analytics tables.** Once a table has a row policy, ClickHouse hides its rows from every user
  the policy does not name. That would need the API and Superset users listed on every table, and an unrelated
  change could take their data away.
- **A custom setting naming the tenant.** It needs `custom_settings_prefixes` in the server configuration, and a user
  allowed to set it could set another tenant's id. A per-tenant database needs neither.
