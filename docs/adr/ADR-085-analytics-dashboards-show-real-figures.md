# ADR-085 — The Analytics dashboards show real figures

Status: Accepted · Date: 2026-12-03 · Tracker: REQ-UI-017, REQ-UI-023, REQ-UI-031 · Amends: ADR-080, ADR-020

## Context

The embedded Superset dashboards (ADR-012, ADR-080 Insights+) loaded without errors (T-675 passed), but much of what they
drew was empty, wrong or unreadable on the dev stack:

- **Discovery runs by outcome** said "No results" on every tenant. Nothing wrote ClickHouse `discovery_runs`: the
  scheduler records each collector run in Postgres (`collector_runs`) only. The console dashboard's discovery figures
  (`EstateStatsService`) and DOQL read the same empty table.
- **Services by lowest SLA budget** read N/A for every service: the BSM engine emits `budgetRemainingMinutes: null` on
  every health change, and no tenant has an SLA assigned. **Services by lowest score** read 0 for every service: each had
  been down at least once, so the minimum of the state scores is always 0.
- **Health and events over time** counted change records per hour across a year, which draws a spike, not a picture of
  how long anything was in a state.
- **CIs by layer over time** counted the CIs that got a new version each day, so the synthetic estate's load day was one
  spike of 348k and every later day almost nothing.
- **Audit actions** was a pie of 78 slices.
- **Labels were invisible.** Superset draws pie labels and table text in the theme's `grayscale.dark2` and axis labels in
  `dark1`. The Horizon overrides had kept Superset's light-theme meaning for those names and set them to near-black, so on
  the dark cards the labels vanished.

## Decision

1. **Discovery runs reach the warehouse.** When the dispatcher delivers `openmap.discovery.job.completed|failed` to
   ClickHouse, it reads the collector runs those events name (`data.runId`) from Postgres and writes them to
   `discovery_runs` with the events (`apps/reconciler/src/worker/discovery-runs.ts`). No contract changes: the event
   already carried the run id. `pnpm --filter @openmap/reconciler backfill-discovery-runs [--tenant <id>]` copies the
   runs recorded before this. The table is a ReplacingMergeTree keyed by run, so a second copy keeps one row.
2. **Service health is time, not change records.** `openmap_service_health` gains `seconds`: how long the service stayed
   in each state, until its next change or until now (`leadInFrame` per service). The service dashboard now shows:
   - hours in each state per day;
   - the time in each state;
   - services by **availability** (the share of time not down);
   - services by **hours down**.

   The SLA budget left is the SLA screen's figure: SLAs are assigned per service, and the health history carries no budget.
3. **The estate's size over time.** `openmap_layer_counts` counts every CI on each day from its first version to its
   retirement (today while it is current), by layer, over the last `ANALYTICS.estateHistoryDays` (90). It takes about
   1 s on the 550k-CI scale tenant.
4. **Ranked, readable charts.**
   - Events by type is daily, with a legend and the top `ANALYTICS.topSeries`.
   - Audit actions become a top-10 table.
   - Pies name their slices with outside labels.
   - Superset 4.1 draws ECharts legend text in a fixed dark grey the theme cannot reach, so pies need no legend. Time
     charts keep theirs; their tooltips name each series.
5. **Theme greys mean text on dark.** `grayscale.dark1`/`dark2` are the console's secondary and primary text colours and
   `light1`…`light5` the dark surfaces (`deploy/compose/superset/superset_config.py`).
6. **Provisioning follows the specs.** An existing virtual dataset gets its spec's SQL, and its columns are refreshed. A
   chart on a dashboard that the spec no longer names is detached, so renames do not leave orphans at the bottom.

## Consequences

- A fresh install fills `discovery_runs` as jobs finish. An existing one runs the backfill once.
- The API re-provisions on start, so a new API image brings the dashboards up to date. Superset needs a restart for the
  theme.
- Tests:
  - T-691: the dispatcher writes a completed job's run, and the backfill pages through the runs.
  - T-674: the datasets with the time-in-state column and the estate counted per day.
  - T-675: the e2e, unchanged.
