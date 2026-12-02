# REQ-PERF-006: telemetry fleet p95 at the scale-1 estate

Measured 2026-12-02 on the dev stack, a Windows host with Docker Desktop. The tenant is `570b1953`: 504,474 CIs with
samples, out of 551k. The test is `pnpm --filter @openmap/perf telemetry-budget --tenant 570b1953-…`, k6 with 8
virtual users for 60 s. It mixes every sort key, six filters (none, one category, two categories, down/degraded,
category with text, text) and offsets 0, 200 and 2000. The budget is `PERF_BUDGETS.screenInteractionP95Ms` = 100 ms.

| State of the code                                         | p95 (ms) | median (ms) | event-loop lag max | lag p90 |
| --------------------------------------------------------- | -------- | ----------- | ------------------ | ------- |
| Before (REQ-UI-027 as shipped)                            | 275      | 141         | several s          | —       |
| Sorting in a worker thread                                | 355      | 133         | 0.30 s             | 0.09 s  |
| Plus `ci` fields from the snapshot                        | 263      | 109         | 0.20 s             | 0.10 s  |
| Plus duty-cycle-bounded rebuilds                          | 282–358  | 146–158     | 0.44 s             | 0.15 s  |
| **Plus candidate orders (merged parts, kept text orders)** | **35–37** | **17–18**  | **0.04 s**         | **0.02 s** |

The 138k-CI tenant (`4ca6233c`) measured p95 96 ms on the same day (57 ms in November), so the host was about 1.7×
slower than when the gap was first recorded.

## What made the difference

Timing `pageFleet` on the real snapshot (a scratch harness, not committed) showed the cost:
- a sparse filter scanned the whole 504k-row order: two categories, or down/degraded (1,479 rows);
- each page then cost 50–65 ms;
- with Node answering one request at a time, 8 users queued behind those pages.

The per-filter times on the real snapshot:

| Filter (worst over sort keys)        | before | after   |
| ------------------------------------ | ------ | ------- |
| two categories                       | 65 ms  | 0.33 ms |
| down or degraded                     | 67 ms  | 0.39 ms |
| category and text                    | 32 ms  | 0.32 ms |
| text                                 | 51 ms  | 0.10 ms |
| none, one category                   | < 1 ms | < 1 ms  |

The changes, all in `apps/api/src/telemetry`:

1. **Candidate orders.** A page walks the smallest of three candidate lists, each already in the sort's order and kept
   on the snapshot:
   - the text matches that pass its category and health filters;
   - its categories' rows;
   - its health states' rows.
   Parts are merged by sort position (`mergeByPosition`). Tested against a full sort and filter: T-684.
2. **Text matches kept per snapshot** (`TELEMETRY.textCacheEntries`), with their counts by category and health.
3. **Sorting in a worker thread** (`fleet-order.worker.ts`) from 20k rows (`TELEMETRY.workerRows`). The orders are
   typed arrays of ranks. Row mapping yields every 20k rows. The longest event-loop stall during a rebuild fell from
   several seconds to under half a second. Orders are equivalent to the comparators: T-681.
4. **`FleetRow.ci` answered from the snapshot** when a page selects only id, name, displayName, code, type and layer:
   the console's and the test's selections. Any other selection loads the CI as before: T-682.
5. **Rebuilds bounded** to four times their build time (`TELEMETRY.rebuildIntervalFactor`), at least every 30 s. A
   500k-row snapshot builds in about 17 s and now refreshes about every 70 s: T-683.
6. **Cheaper fetches per rebuild.**
   - ClickHouse returns one compact row per CI with every measure (`queryCompact`, JSONCompactEachRow).
   - CI names, sites and addresses are read in full every 5 minutes (`TELEMETRY.ciRefreshMs`); in between, only CIs
     that newly have samples are read.

The console's telemetry e2e passes in both locales on the rebuilt image.
