# ADR-087 — DOQL is served by the API only; the console has no DOQL screen

Status: Accepted · Date: 2026-12-03 · Tracker: REQ-UI-022 · Amends: ADR-079

## Context

ADR-079 gave DOQL (read-only SQL over the tenant's data) three ways in: a console screen (`/doql`: editor, views,
result grid, CSV download, saved queries), GraphQL (`doqlSchema`, `runDoql`, `doqlQueries`, `saveDoqlQuery`,
`deleteDoqlQuery`) and REST `POST /api/v1/doql`. Syed (2026-12-03) saw no need for DOQL in the web UI.

In Device42, DOQL is mostly used by reporting tools and integrations through the API. For people in the console,
standard reports, the Analytics dashboards and the assistant answer the questions a SQL editor would. Ad hoc SQL for
administrators is Superset's SQL Lab, reached through "Open Superset".

## Decision

1. The console screen is removed: its route, navigation entry, components, query hooks, the CSV download helper, its
   `doql.*` and `nav.doql` messages (en and ar) and the constants only the screen used (`DOQL.starterQuery`,
   `DOQL.editorRows`, `DOQL.csvMediaType`, `DOQL.csvFileName`).
2. DOQL itself is unchanged: the per-tenant ClickHouse users and views, limits, saved queries, GraphQL operations and
   REST route of ADR-079 stay. No contract changes. `doqlCsv` stays in `@openmap/contracts` for API clients.
   Settings › API still lists `POST /api/v1/doql`.
3. Saved queries are created, renamed and deleted through GraphQL; REST runs them by name.
4. T-671 becomes an API e2e: the navigation has no DOQL entry and `/<locale>/doql` is not a page; GraphQL lists every
   contract view; a query saved through GraphQL runs over REST by name and as SQL with the same result; SQL outside
   the tenant views and a body giving both SQL and a name are refused; the saved query is deleted. T-669 (integration)
   is unchanged.

## Consequences

- One screen fewer to maintain, translate and keep within the Lighthouse budget.
- Anyone who wants DOQL from a browser uses Superset SQL Lab or a script against the API.
- Restoring the screen would need a new ADR; the API it used is still there.
