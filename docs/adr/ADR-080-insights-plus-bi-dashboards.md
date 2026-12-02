# ADR-080 — Insights+: a library of tenant-scoped BI dashboards in the embedded Superset

Status: Accepted · Date: 2026-12-02 · Tracker: REQ-UI-023 (builds on REQ-UI-017, ADR-012, ADR-076)

## Context

Device42 Insights+ is a BI module: prebuilt dashboards over the CMDB that each customer sees for their own data.
CAPABILITY-MAP.md maps it to "embedded Superset, row-level filters per tenant".

REQ-UI-017 embeds one Superset dashboard, the estate dashboard (discovery runs, CIs by layer over time, service
health, audit actions, events). Its guest token carries a row-level clause `tenant_id = '<tenant>'`. One operations
dashboard is not a BI library. Inventory, capacity and service-health views were missing, and so was a way to choose
among dashboards.

## Decision

- **Contract.** `ANALYTICS_DASHBOARDS` = `estate`, `inventory`, `capacity`, `services` (`packages/contracts/src/analytics.ts`).
  - GraphQL 1.51.0: enum `AnalyticsDashboard`, `analyticsDashboards`, `analyticsEmbed(dashboard)` (estate when none
    is named), `AnalyticsEmbed.dashboard`. Additive.
- **Provisioning.** The API provisions every dashboard idempotently by slug on the first embed in a process, through
  Superset's REST API as today: datasets, charts (found by name, so names are unique across dashboards), layout, CSS,
  embedding. The guest role is set up once.
- **Datasets.** New virtual datasets over the analytics tables. Each names `tenant_id`, so the guest token's clause
  applies, and joins in display names where a chart ranks things:
  - `openmap_ci_current`: current CIs.
  - `openmap_subnet_utilisation`: merged daily rollup.
  - `openmap_rack_power`: `dcim.power.watts` samples by their `rack` and `pdu` labels.
  - `openmap_host_cpu`: CPU samples with the host name.
  - `openmap_service_health`: health history with the service name.
- **Dashboards.**
  - **Inventory:** total CIs; by layer, by lifecycle; by layer and type; by discovering collector.
  - **Capacity:** subnet utilisation daily peak and the busiest subnets; rack draw hourly peak and racks by peak
    draw; host CPU hourly average and the busiest hosts.
  - **Service health:** health over time; services by lowest SLA budget; health states; services by lowest score.
  - **Estate:** unchanged.
- **Console.** The Analytics screen gets a segmented control of the dashboards, with each one's description. The
  token fetcher asks again for the dashboard on screen.
- **Observability.** An `analytics.embed` span, and `openmap_analytics_dashboard_views_total{dashboard}` beside the
  existing token counter.

## Consequences

- Rack power reads the raw samples by the `rack` label. The `power_by_rack_hourly` rollup reads `labels['rack_id']`,
  which the collectors do not set, so it stays empty. Fixing the rollup (or the label) is a follow-up. The capacity
  dashboard does not depend on it.
- Chart titles are Superset objects and stay in English for both locales, as the estate dashboard's always have. The
  console's own chrome (picker, descriptions) is translated.
- CI's integration job runs without Superset. The datasets' SQL and tenant filtering are tested against ClickHouse
  (T-674); the dashboards themselves are exercised by the e2e on the full stack (T-675).

## Alternatives considered

- **Native charts in the console.** It would duplicate what Superset already gives users: drill, filters and their
  own charts from the same datasets. ADR-076 keeps Superset as the BI surface.
- **One large dashboard with tabs.** Superset tabs share one guest token and one load, so every chart's queries run
  whatever tab is shown. Separate dashboards load only what is viewed.
