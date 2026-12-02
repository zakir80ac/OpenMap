// REQ-UI-027 — the health and telemetry fleet: every CI with a latest CPU, memory, IOPS, throughput or Apdex sample,
// with its category, site, address and health, filtered, sorted and paged for a virtualised table.
// - One snapshot per tenant joins the three stores: ClickHouse `metrics_latest` (the measurements), Postgres (the CIs
//   that reported them) and Memgraph (health as the BSM engine propagates it).
// - Every request is answered from the snapshot. A stale one keeps answering while a rebuild runs in the background,
//   so on a 100k-CI tenant a page costs a linear filter over rows already sorted for that sort key.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { Injectable } from '@nestjs/common';
import { BSM, TELEMETRY, TIME } from '@openmap/constants';
import {
  FLEET_ATTRIBUTES,
  FLEET_MEASURES,
  FLEET_METRICS,
  FLEET_SORTS,
  FLEET_METRIC_NAMES,
  type CiLayer,
  type FleetMeasure,
  type FleetSort,
} from '@openmap/contracts';
import { Prisma } from '@openmap/db';
import { withSpan } from '@openmap/telemetry';
import type { HealthState } from '../ci/ci.types.js';
import { ClickHouseService } from '../db/clickhouse.service.js';
import { GraphService } from '../db/graph.service.js';
import { PrismaService } from '../db/prisma.service.js';
import { TRACER_NAME } from '../metrics/graphql-metrics.hook.js';
import { LINE, mergeByPosition, orderFleet, type FleetColumns, type FleetOrders } from './fleet-order.js';
import { MetricsService } from '../metrics/metrics.service.js';

export interface FleetRowView {
  ciId: string;
  /** The CI's display name (the table's name column and sort). */
  name: string;
  /** REQ-PERF-006: the CI's own name, short code and type, so a page answers `ci { id name displayName code type layer }` from the snapshot. */
  ciName: string;
  code: string;
  type: string;
  layer: CiLayer;
  site: string | null;
  address: string | null;
  health: HealthState;
  cpu: number | null;
  memory: number | null;
  iops: number | null;
  throughput: number | null;
  apdex: number | null;
  observedAt: Date | null;
  /** Lower-case name, address and site, for the text filter. */
  search: string;
  /** Position by name; the numeric tie-break every other order uses (a collator compare per pair is too slow at 500k). */
  rank: number;
}

export interface FleetFilter {
  layers: readonly CiLayer[] | null;
  health: readonly HealthState[] | null;
  text: string | null;
}

export interface FleetPageView {
  items: FleetRowView[];
  total: number;
  healthy: number;
  degraded: number;
  down: number;
  unknown: number;
  asOf: Date;
}

export interface FleetSnapshot {
  rows: readonly FleetRowView[];
  builtAt: Date;
  /** Each sort key's order as ranks (indexes into `rows`), computed when the snapshot is built. */
  sorted: Map<FleetSort, Int32Array>;
  /**
   * Every row's search text in rank order, one per line, and where each starts: a text filter is one native indexOf
   * scan over this string instead of a substring test per row (100 ms against a few on 500k rows).
   */
  haystack: string;
  starts: Int32Array;
  /** Rows by category and health, for the pills and the total without a scan. */
  counts: Map<CiLayer, Record<HealthState, number>>;
  /** Each sort key's order split by category: a one-category page reads only its rows and stops when it is full. */
  sortedByLayer: Map<FleetSort, Map<CiLayer, Int32Array>>;
  /**
   * REQ-PERF-006: the matches of the texts asked for since the snapshot was built, with their counts by category and
   * health, so a filtered table that is scrolled, re-sorted or narrowed by category does not scan the haystack again.
   */
  textCache: Map<string, TextMatch>;
  /** REQ-PERF-006: how long the snapshot took to build, which sets how soon it is rebuilt (refreshAfterMs). */
  buildMs: number;
  /** REQ-PERF-006: each sort key's order split by health, like sortedByLayer. */
  sortedByHealth: Map<FleetSort, Map<HealthState, Int32Array>>;
  /** REQ-PERF-006: each rank's position in every sort key's order. */
  positions: Map<FleetSort, Int32Array>;
  /** REQ-PERF-006: several categories' or health states' parts merged back into a sort order, kept for the next page. */
  mergeCache: Map<string, Int32Array>;
}

/** The rows a text filter matches (a byte per rank) and how many of them fall in each category and health. */
export interface TextMatch {
  marks: Uint8Array;
  /**
   * REQ-PERF-006: the matched ranks that also pass a page's category and health filters, in a sort key's order, built
   * when a page first asks for that combination (keyed by sort, categories and health states).
   */
  ordered: Map<string, Int32Array>;
  counts: Map<CiLayer, Record<HealthState, number>>;
}


/** Ranks whose search text contains the needle, as a byte per rank. */
export function textMatches(snapshot: Pick<FleetSnapshot, 'haystack' | 'starts'>, needle: string): Uint8Array {
  const { haystack, starts } = snapshot;
  const marks = new Uint8Array(starts.length);
  if (needle === '' || needle.includes(LINE)) return marks;
  let at = haystack.indexOf(needle);
  while (at >= 0) {
    // The row holding `at`: the last start at or before it.
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((starts[mid] ?? 0) <= at) lo = mid;
      else hi = mid - 1;
    }
    marks[lo] = 1;
    at = haystack.indexOf(needle, starts[lo + 1] ?? haystack.length);
  }
  return marks;
}

const HEALTH_STATES = ['healthy', 'degraded', 'down', 'unknown'] as const satisfies readonly HealthState[];
/** Worst first: BSM.healthOrder runs best to worst. */
const HEALTH_RANK = new Map<HealthState, number>(BSM.healthOrder.map((h, i) => [h, BSM.healthOrder.length - i]));

const byRank = (a: FleetRowView, b: FleetRowView): number => a.rank - b.rank;

/** A text filter's matches, from the snapshot's cache or scanned once and kept (the oldest kept text goes first). */
export function matchText(snapshot: Pick<FleetSnapshot, 'haystack' | 'starts' | 'rows' | 'textCache'>, needle: string): TextMatch {
  const kept = snapshot.textCache.get(needle);
  if (kept !== undefined) return kept;
  const marks = textMatches(snapshot, needle);
  const counts = new Map<CiLayer, Record<HealthState, number>>();
  for (let rank = 0; rank < marks.length; rank++) {
    if (marks[rank] !== 1) continue;
    const row = snapshot.rows[rank];
    if (row === undefined) continue;
    const c = counts.get(row.layer) ?? emptyCounts();
    c[row.health]++;
    counts.set(row.layer, c);
  }
  const match = { marks, counts, ordered: new Map<string, Int32Array>() };
  if (snapshot.textCache.size >= TELEMETRY.textCacheEntries) {
    const oldest = snapshot.textCache.keys().next();
    if (oldest.done !== true) snapshot.textCache.delete(oldest.value);
  }
  snapshot.textCache.set(needle, match);
  return match;
}

/** The comparator of a sort key over ranked rows: a measure highest first with no value last, health worst first, or the name. */
export function fleetComparator(sort: FleetSort): (a: FleetRowView, b: FleetRowView) => number {
  if (sort === 'name') return byRank;
  if (sort === 'health') return (a, b) => (HEALTH_RANK.get(a.health) ?? 0) - (HEALTH_RANK.get(b.health) ?? 0) || byRank(a, b);
  const key: FleetMeasure = sort;
  return (a, b) => {
    const x = a[key];
    const y = b[key];
    if (x !== y) return x === null ? 1 : y === null ? -1 : y - x;
    return byRank(a, b);
  };
}

/** The columns a snapshot's orders are computed from (fleet-order.ts), and the category of each index. */
export function fleetColumns(rows: ReadonlyArray<Omit<FleetRowView, 'rank'>>): { columns: FleetColumns; layers: CiLayer[] } {
  const layers: CiLayer[] = [];
  const layerIndex = new Map<CiLayer, number>();
  const n = rows.length;
  const measures = { cpu: new Float64Array(n), memory: new Float64Array(n), iops: new Float64Array(n), throughput: new Float64Array(n), apdex: new Float64Array(n) };
  const health = new Int32Array(n);
  const layerOf = new Uint8Array(n);
  const names: string[] = new Array<string>(n);
  const ids: string[] = new Array<string>(n);
  const searches: string[] = new Array<string>(n);
  for (let i = 0; i < n; i++) {
    const r = rows[i];
    if (r === undefined) continue;
    let l = layerIndex.get(r.layer);
    if (l === undefined) {
      l = layers.length;
      layers.push(r.layer);
      layerIndex.set(r.layer, l);
    }
    layerOf[i] = l;
    health[i] = HEALTH_RANK.get(r.health) ?? 0;
    for (const m of FLEET_MEASURES) measures[m][i] = r[m] ?? Number.NaN;
    names[i] = r.name.replaceAll(LINE, ' ');
    ids[i] = r.ciId;
    searches[i] = r.search.replaceAll(LINE, ' ');
  }
  return { columns: { names: names.join(LINE), ids: ids.join(LINE), searches: searches.join(LINE), measures, health, layers: layerOf, layerCount: layers.length }, layers };
}

/** A snapshot from its rows and their computed orders: ranks the rows, keeps the orders and counts by category and health. */
export function assembleSnapshot(rows: ReadonlyArray<Omit<FleetRowView, 'rank'>>, layers: readonly CiLayer[], orders: FleetOrders, builtAt: Date): FleetSnapshot {
  const ranked: FleetRowView[] = new Array<FleetRowView>(orders.byRank.length);
  const counts = new Map<CiLayer, Record<HealthState, number>>();
  for (let rank = 0; rank < orders.byRank.length; rank++) {
    const source = rows[orders.byRank[rank] ?? 0];
    if (source === undefined) continue;
    const row: FleetRowView = Object.assign<Omit<FleetRowView, 'rank'>, { rank: number }>(source, { rank });
    ranked[rank] = row;
    const c = counts.get(row.layer) ?? emptyCounts();
    c[row.health]++;
    counts.set(row.layer, c);
  }
  const sorted = new Map<FleetSort, Int32Array>();
  const sortedByLayer = new Map<FleetSort, Map<CiLayer, Int32Array>>();
  for (const sort of FLEET_SORTS) {
    sorted.set(sort, orders.orders[sort]);
    const parts = new Map<CiLayer, Int32Array>();
    orders.byLayer[sort].forEach((part, l) => {
      const layer = layers[l];
      if (layer !== undefined) parts.set(layer, part);
    });
    sortedByLayer.set(sort, parts);
  }
  const healthOfCode = new Map<number, HealthState>([...HEALTH_RANK].map(([h, code]) => [code, h]));
  const sortedByHealth = new Map<FleetSort, Map<HealthState, Int32Array>>();
  const positions = new Map<FleetSort, Int32Array>();
  for (const sort of FLEET_SORTS) {
    const parts = new Map<HealthState, Int32Array>();
    orders.byHealth[sort].forEach((part, code) => {
      const h = healthOfCode.get(code);
      if (h !== undefined) parts.set(h, part);
    });
    sortedByHealth.set(sort, parts);
    positions.set(sort, orders.positions[sort]);
  }
  return {
    rows: ranked, builtAt, sorted, haystack: orders.haystack, starts: orders.starts, counts, sortedByLayer, textCache: new Map(), buildMs: 0,
    sortedByHealth, positions, mergeCache: new Map(),
  };
}

/** Ranks rows by name, orders them for every sort key and counts them by category and health, so no request sorts. */
export function prepareSnapshot(rows: ReadonlyArray<Omit<FleetRowView, 'rank'>>, builtAt: Date): FleetSnapshot {
  const { columns, layers } = fleetColumns(rows);
  return assembleSnapshot(rows, layers, orderFleet(columns), builtAt);
}

/**
 * REQ-PERF-006: how old a snapshot may get before it is rebuilt: TELEMETRY.snapshotMs, or TELEMETRY.rebuildIntervalFactor
 * times its build when that is longer, so a large tenant's rebuilds never take more than a share of the API's time.
 */
export function refreshAfterMs(snapshot: Pick<FleetSnapshot, 'buildMs'>): number {
  return Math.max(TELEMETRY.snapshotMs, snapshot.buildMs * TELEMETRY.rebuildIntervalFactor);
}

/** The compiled worker beside this module (dist/telemetry); absent when the sources run directly (tests, tsx). */
const ORDER_WORKER = new URL('./fleet-order.worker.js', import.meta.url);

/**
 * REQ-PERF-006: the orders of a large snapshot computed in a worker thread, so seconds of sorting never hold the event
 * loop that answers every request; small snapshots, and runs from the sources, order inline.
 */
export async function orderOffThread(columns: FleetColumns, rowCount: number): Promise<FleetOrders> {
  if (rowCount < TELEMETRY.workerRows || !existsSync(fileURLToPath(ORDER_WORKER))) return orderFleet(columns);
  return new Promise<FleetOrders>((resolve, reject) => {
    const worker = new Worker(ORDER_WORKER);
    worker.once('message', (orders: FleetOrders) => {
      resolve(orders);
      void worker.terminate();
    });
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (code !== 0) reject(new Error('fleet order worker exited with ' + String(code)));
    });
    const buffers: ArrayBufferLike[] = [...Object.values(columns.measures).map((m) => m.buffer), columns.health.buffer, columns.layers.buffer];
    worker.postMessage(columns, buffers.filter((b): b is ArrayBuffer => b instanceof ArrayBuffer));
  });
}

function emptyCounts(): Record<HealthState, number> {
  return { healthy: 0, degraded: 0, down: 0, unknown: 0 };
}

/**
 * One page of the fleet from a snapshot; pure, so the paging rules are tested without the stores. The health counts
 * and the total come from the snapshot's per-category counts, or from the text matches, so the ordered rows are only
 * walked until the page is full.
 */
export function pageFleet(snapshot: FleetSnapshot, filter: FleetFilter, sort: FleetSort, first: number, offset: number): FleetPageView {
  const layers = filter.layers !== null && filter.layers.length > 0 ? new Set(filter.layers) : null;
  const health = filter.health !== null && filter.health.length > 0 ? new Set(filter.health) : null;
  const text = filter.text?.trim().toLowerCase() ?? '';
  const match = text === '' ? null : matchText(snapshot, text);
  const ordered = candidates(snapshot, sort, layers, health, match);
  const matches = match === null ? null : match.marks;
  const counts = emptyCounts();
  for (const [layer, c] of match === null ? snapshot.counts : match.counts) {
    if (layers !== null && !layers.has(layer)) continue;
    for (const h of HEALTH_STATES) counts[h] += c[h];
  }
  const total = HEALTH_STATES.reduce((n, h) => n + (health === null || health.has(h) ? counts[h] : 0), 0);
  const items: FleetRowView[] = [];
  const start = Math.max(offset, 0);
  const take = Math.min(Math.max(first, 0), TELEMETRY.maxPageSize);
  let seen = 0;
  for (const rank of ordered) {
    if (items.length >= take || seen >= total) break;
    const row = snapshot.rows[rank];
    if (row === undefined) continue;
    if (layers !== null && !layers.has(row.layer)) continue;
    if (matches !== null && matches[row.rank] !== 1) continue;
    if (health !== null && !health.has(row.health)) continue;
    if (seen >= start) items.push(row);
    seen++;
  }
  return { items, total, ...counts, asOf: snapshot.builtAt };
}

/**
 * REQ-PERF-006: the ranks a page walks, in the sort's order: the smallest of the text matches, the chosen categories'
 * rows and the chosen health states' rows, each already in that order (merged and kept on the snapshot), so a sparse
 * filter on a 500k-row snapshot reads its few rows instead of scanning the whole order. The other filters are still
 * checked on every row walked.
 */
function candidates(snapshot: FleetSnapshot, sort: FleetSort, layers: ReadonlySet<CiLayer> | null, health: ReadonlySet<HealthState> | null, match: TextMatch | null): Int32Array {
  const full = snapshot.sorted.get(sort) ?? Int32Array.from([...snapshot.rows].sort(fleetComparator(sort)), (r) => r.rank);
  const options: Int32Array[] = [];
  if (match !== null) return textOrder(snapshot, match, sort, layers, health, full);
  if (layers !== null) options.push(merged(snapshot, sort, 'layer', [...layers], snapshot.sortedByLayer.get(sort), full));
  if (health !== null) options.push(merged(snapshot, sort, 'health', [...health], snapshot.sortedByHealth.get(sort), full));
  let best = full;
  for (const o of options) if (o.length < best.length) best = o;
  return best;
}

/** The parts of the chosen keys merged into the sort order; the full order when the parts are not kept. */
function merged<K extends string>(snapshot: FleetSnapshot, sort: FleetSort, kind: string, keys: readonly K[], parts: ReadonlyMap<K, Int32Array> | undefined, full: Int32Array): Int32Array {
  if (parts === undefined) return full;
  const chosen = [...new Set(keys)].sort();
  const key = sort + '|' + kind + '|' + chosen.join(',');
  const kept = snapshot.mergeCache.get(key);
  if (kept !== undefined) return kept;
  const position = snapshot.positions.get(sort);
  const lists = chosen.map((k) => parts.get(k) ?? new Int32Array(0));
  const out = position === undefined ? full : mergeByPosition(lists, position);
  if (snapshot.mergeCache.size >= TELEMETRY.textCacheEntries) {
    const oldest = snapshot.mergeCache.keys().next();
    if (oldest.done !== true) snapshot.mergeCache.delete(oldest.value);
  }
  snapshot.mergeCache.set(key, out);
  return out;
}

/**
 * The rows a text filter matches that also pass the category and health filters, in the sort order: built once per
 * combination and kept with the match (at most TELEMETRY.textCacheEntries), so every page of it reads only its rows.
 */
function textOrder(snapshot: FleetSnapshot, match: TextMatch, sort: FleetSort, layers: ReadonlySet<CiLayer> | null, health: ReadonlySet<HealthState> | null, full: Int32Array): Int32Array {
  const key = sort + '|' + (layers === null ? '' : [...layers].sort().join(',')) + '|' + (health === null ? '' : [...health].sort().join(','));
  const kept = match.ordered.get(key);
  if (kept !== undefined) return kept;
  const picked: number[] = [];
  for (let rank = 0; rank < match.marks.length; rank++) {
    if (match.marks[rank] !== 1) continue;
    const row = snapshot.rows[rank];
    if (row === undefined || (layers !== null && !layers.has(row.layer)) || (health !== null && !health.has(row.health))) continue;
    picked.push(rank);
  }
  const ranks = Int32Array.from(picked);
  const position = snapshot.positions.get(sort);
  const out = position === undefined ? full : sort === 'name' ? ranks : ranks.sort((a, b) => (position[a] ?? 0) - (position[b] ?? 0));
  if (match.ordered.size >= TELEMETRY.textCacheEntries) {
    const oldest = match.ordered.keys().next();
    if (oldest.done !== true) match.ordered.delete(oldest.value);
  }
  match.ordered.set(key, out);
  return out;
}

interface CiRow {
  id: string;
  name: string;
  ciName: string;
  code: string;
  type: string;
  layer: CiLayer;
  site: string | null;
  address: string | null;
}

interface Entry {
  snapshot: FleetSnapshot | null;
  building: Promise<FleetSnapshot> | null;
  usedAt: number;
}

@Injectable()
export class TelemetryService {
  private readonly cache = new Map<string, Entry>();
  /** REQ-PERF-006: each tenant's CI rows, read in full every TELEMETRY.ciRefreshMs (see cachedCis). */
  private readonly ciRows = new Map<string, { rows: Map<string, CiRow>; absent: Set<string>; fetchedAt: number }>();

  constructor(
    private readonly clickhouse: ClickHouseService,
    private readonly prisma: PrismaService,
    private readonly graph: GraphService,
    private readonly metrics: MetricsService,
  ) {}

  async fleet(tenantId: string, filter: FleetFilter, sort: FleetSort, first: number, offset: number): Promise<FleetPageView> {
    return pageFleet(await this.snapshot(tenantId), filter, sort, first, offset);
  }

  /** The tenant's snapshot: built on first use, then refreshed in the background once older than TELEMETRY.snapshotMs. */
  async snapshot(tenantId: string, now: number = Date.now()): Promise<FleetSnapshot> {
    const entry = this.cache.get(tenantId) ?? { snapshot: null, building: null, usedAt: now };
    entry.usedAt = now;
    this.cache.set(tenantId, entry);
    this.evict();
    const stale = entry.snapshot === null || now - entry.snapshot.builtAt.getTime() >= refreshAfterMs(entry.snapshot);
    if (stale && entry.building === null) {
      entry.building = this.build(tenantId)
        .then((snapshot) => {
          entry.snapshot = snapshot;
          return snapshot;
        })
        .finally(() => {
          entry.building = null;
        });
      // A background refresh that fails leaves the old snapshot answering; the metric records the failure.
      if (entry.snapshot !== null) entry.building.catch(() => undefined);
    }
    if (entry.snapshot !== null) return entry.snapshot;
    if (entry.building === null) throw new Error('telemetry snapshot for ' + tenantId + ' is neither built nor building');
    return entry.building;
  }

  private evict(): void {
    if (this.cache.size <= TELEMETRY.snapshotTenants) return;
    const oldest = [...this.cache.entries()].sort((a, b) => a[1].usedAt - b[1].usedAt)[0];
    if (oldest !== undefined) this.cache.delete(oldest[0]);
  }

  private async build(tenantId: string): Promise<FleetSnapshot> {
    const started = Date.now();
    try {
      const snapshot = await withSpan(TRACER_NAME, 'telemetry.snapshot', { 'openmap.tenant': tenantId }, async () => {
        const latest = await this.latest(tenantId);
        const ids = [...latest.keys()];
        const [cis, health] = await Promise.all([this.cachedCis(tenantId, ids, Date.now()), this.health(tenantId)]);
        // Built in chunks that yield to the event loop: on a 500k-CI tenant the mapping alone is about a second.
        const rows: Array<Omit<FleetRowView, 'rank'>> = [];
        for (let i = 0; i < cis.length; i++) {
          if (i > 0 && i % TELEMETRY.buildChunkRows === 0) await new Promise<void>((done) => setImmediate(done));
          const ci = cis[i];
          if (ci === undefined) continue;
          const m = latest.get(ci.id) ?? { values: {}, at: 0 };
          rows.push({
            ciId: ci.id,
            name: ci.name,
            ciName: ci.ciName,
            code: ci.code,
            type: ci.type,
            layer: ci.layer,
            site: ci.site,
            address: ci.address,
            health: health.get(ci.id) ?? 'unknown',
            cpu: m.values.cpu ?? null,
            memory: m.values.memory ?? null,
            iops: m.values.iops ?? null,
            throughput: m.values.throughput ?? null,
            apdex: m.values.apdex ?? null,
            observedAt: m.at === 0 ? null : new Date(m.at),
            search: [ci.name, ci.address ?? '', ci.site ?? ''].join(' ').toLowerCase(),
          });
        }
        const { columns, layers } = fleetColumns(rows);
        return assembleSnapshot(rows, layers, await orderOffThread(columns, rows.length), new Date());
      });
      snapshot.buildMs = Date.now() - started;
      this.metrics.telemetrySnapshot.observe({ outcome: 'ok' }, snapshot.buildMs / TIME.msPerSecond);
      return snapshot;
    } catch (err) {
      this.metrics.telemetrySnapshot.observe({ outcome: 'error' }, (Date.now() - started) / TIME.msPerSecond);
      throw err;
    }
  }

  /**
   * Latest value per CI and measure, and the newest sample instant per CI. REQ-PERF-006: ClickHouse pivots the
   * samples into one compact row per CI (a measure's latest value across its metric names, null where it has none), so
   * a 500k-CI tenant is 500k small arrays to parse rather than a million objects.
   */
  private async latest(tenantId: string): Promise<Map<string, { values: Partial<Record<FleetMeasure, number>>; at: number }>> {
    const params: Record<string, string | readonly string[]> = { tenantId, metrics: [...FLEET_METRIC_NAMES] };
    const columns = FLEET_MEASURES.map((m) => {
      params['m_' + m] = [...FLEET_METRICS[m]];
      const has = 'metric IN {m_' + m + ':Array(String)}';
      return 'if(countIf(' + has + ') = 0, NULL, argMaxIf(value, ts, ' + has + '))';
    });
    // `ci`, not `ci_id`: ClickHouse applies SELECT aliases in WHERE, so a string alias would break the UUID filter.
    const rows = await this.clickhouse.queryCompact<[string, string | number, ...Array<string | number | null>]>(
      'telemetry_fleet_latest',
      'SELECT toString(ci_id) AS ci, toUnixTimestamp64Milli(max(ts)) AS ms, ' + columns.join(', ') + ' FROM ' +
        this.clickhouse.database +
        '.metrics_latest WHERE tenant_id = {tenantId:UUID} AND metric IN ({metrics:Array(String)}) GROUP BY ci_id',
      params,
    );
    const out = new Map<string, { values: Partial<Record<FleetMeasure, number>>; at: number }>();
    for (const [ci, ms, ...values] of rows) {
      const entry: { values: Partial<Record<FleetMeasure, number>>; at: number } = { values: {}, at: Number(ms) };
      FLEET_MEASURES.forEach((m, i) => {
        const v = values[i];
        if (v !== null && v !== undefined) entry.values[m] = Number(v);
      });
      out.set(ci, entry);
    }
    return out;
  }

  /**
   * REQ-PERF-006: the CIs among the ids, from the tenant's cache of CI rows. The cache is read in full once older than
   * TELEMETRY.ciRefreshMs (names, sites and addresses rarely change); in between, only CIs that newly have samples are
   * read. A CI retired meanwhile leaves the table at the next full read.
   */
  private async cachedCis(tenantId: string, ids: readonly string[], now: number): Promise<CiRow[]> {
    let cache = this.ciRows.get(tenantId);
    if (cache === undefined || now - cache.fetchedAt >= TELEMETRY.ciRefreshMs) {
      const rows = await this.cis(tenantId, ids);
      cache = { rows: new Map(rows.map((r) => [r.id, r])), absent: new Set<string>(), fetchedAt: now };
      for (const id of ids) if (!cache.rows.has(id)) cache.absent.add(id);
      this.ciRows.set(tenantId, cache);
    } else {
      const known = cache;
      const missing = ids.filter((id) => !known.rows.has(id) && !known.absent.has(id));
      if (missing.length > 0) {
        const found = await this.cis(tenantId, missing);
        for (const r of found) known.rows.set(r.id, r);
        for (const id of missing) if (!known.rows.has(id)) known.absent.add(id);
      }
    }
    const out: CiRow[] = [];
    for (const id of ids) {
      const row = cache.rows.get(id);
      if (row !== undefined) out.push(row);
    }
    return out;
  }

  /** The current CIs among the ids, one array parameter (an IN list of 100k ids exceeds Postgres's bind limit). */
  private async cis(tenantId: string, ids: readonly string[]): Promise<CiRow[]> {
    if (ids.length === 0) return [];
    const a = FLEET_ATTRIBUTES;
    return this.prisma.client.$queryRaw<CiRow[]>(Prisma.sql`
      SELECT id::text AS id, "displayName" AS name, name AS "ciName", code, type::text AS type, layer::text AS layer,
        NULLIF(attributes->>${a.site}, '') AS site,
        COALESCE(NULLIF(attributes->>${a.fqdn}, ''), NULLIF(identity->>${a.fqdn}, ''), NULLIF(attributes->>${a.ipAddress}, ''),
          NULLIF(identity->>${a.ipAddress}, ''), NULLIF(identity->>${a.managementIp}, '')) AS address
      FROM cis WHERE "tenantId" = ${tenantId}::uuid AND "validTo" IS NULL AND id = ANY(${ids}::uuid[])`);
  }

  /** Health of every CI the BSM engine has judged; the rest are unknown. */
  private async health(tenantId: string): Promise<Map<string, HealthState>> {
    const known = HEALTH_STATES.filter((h) => h !== 'unknown');
    const rows = await this.graph.repo.readOnly<{ id: string; health: HealthState }>(
      'MATCH (c:Ci {tenantId: $tenantId}) WHERE c.health IN $known RETURN c.id AS id, c.health AS health',
      { tenantId, known },
    );
    return new Map(rows.map((r) => [r.id, r.health]));
  }
}

