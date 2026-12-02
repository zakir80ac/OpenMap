// REQ-UI-027 REQ-PERF-006 — the fleet snapshot's orders, computed from plain columns so they can run off the event loop
// (fleet-order.worker.ts) on a large tenant: rows by name (the rank), every sort key's order as ranks, each order split by
// category, and the rank-ordered search haystack with where each row starts. Pure and deterministic: the same columns
// give the same orders in a worker or inline. The comparators are the table's (telemetry.service.ts): a measure highest
// first with no value last, health worst first, the name by locale collation; ties go to the name order.
import { FLEET_MEASURES, type FleetSort } from '@openmap/contracts';

/** What a snapshot's orders are computed from; strings joined by LINE so one copy crosses to a worker. */
export interface FleetColumns {
  /** Row names, LINE-separated, in input order. */
  names: string;
  /** Row ids, LINE-separated: the name order's tie-break. */
  ids: string;
  /** Lower-case search text, LINE-separated (LINE replaced inside each). */
  searches: string;
  /** Each measure's value per row; NaN where the row has none. */
  measures: Readonly<Record<Exclude<FleetSort, 'name' | 'health'>, Float64Array>>;
  /** Health per row as its order position, worst first (lower sorts first). */
  health: Int32Array;
  /** Category per row as an index into the caller's category list. */
  layers: Uint8Array;
  layerCount: number;
}

export interface FleetOrders {
  /** Input index of each rank (rank = position by name). */
  byRank: Int32Array;
  /** Every sort key's order, as ranks. */
  orders: Record<FleetSort, Int32Array>;
  /** Every sort key's order split by category index, as ranks. */
  byLayer: Record<FleetSort, Int32Array[]>;
  /** REQ-PERF-006: every sort key's order split by health code (FleetColumns.health), as ranks. */
  byHealth: Record<FleetSort, Int32Array[]>;
  /** REQ-PERF-006: each rank's position in every sort key's order, to merge parts back into that order. */
  positions: Record<FleetSort, Int32Array>;
  /** Search texts in rank order, LINE-separated, and where each starts. */
  haystack: string;
  starts: Int32Array;
}

export const LINE = String.fromCharCode(0x0a);
const COLLATOR = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

/** The orders of a snapshot's rows; the transferable buffers are returned beside them for postMessage. */
export function orderFleet(c: FleetColumns): FleetOrders {
  const names = c.names === '' ? [] : c.names.split(LINE);
  const ids = c.ids === '' ? [] : c.ids.split(LINE);
  const searches = c.searches === '' ? [] : c.searches.split(LINE);
  const n = names.length;
  const input = Int32Array.from({ length: n }, (_, i) => i);
  const byRank = input.sort((a, b) => COLLATOR.compare(names[a] ?? '', names[b] ?? '') || ((ids[a] ?? '') < (ids[b] ?? '') ? -1 : 1));
  const rankOf = new Int32Array(n);
  for (let r = 0; r < n; r++) rankOf[byRank[r] ?? 0] = r;

  const ranks = (): Int32Array => Int32Array.from({ length: n }, (_, r) => r);
  const healthByRank = new Int32Array(n);
  const layerByRank = new Uint8Array(n);
  for (let r = 0; r < n; r++) {
    const i = byRank[r] ?? 0;
    healthByRank[r] = c.health[i] ?? 0;
    layerByRank[r] = c.layers[i] ?? 0;
  }
  const orders = { name: ranks(), health: ranks().sort((a, b) => (healthByRank[a] ?? 0) - (healthByRank[b] ?? 0) || a - b) } as Record<FleetSort, Int32Array>;
  for (const m of FLEET_MEASURES) {
    const column = c.measures[m];
    const v = new Float64Array(n);
    for (let r = 0; r < n; r++) v[r] = column[byRank[r] ?? 0] ?? Number.NaN;
    orders[m] = ranks().sort((a, b) => {
      const x = v[a] ?? Number.NaN;
      const y = v[b] ?? Number.NaN;
      const xNone = Number.isNaN(x);
      const yNone = Number.isNaN(y);
      if (xNone || yNone) return xNone === yNone ? a - b : xNone ? 1 : -1;
      return y - x || a - b;
    });
  }

  let healthCount = 0;
  for (const h of healthByRank) healthCount = Math.max(healthCount, h + 1);
  const byLayer = {} as Record<FleetSort, Int32Array[]>;
  const byHealth = {} as Record<FleetSort, Int32Array[]>;
  const positions = {} as Record<FleetSort, Int32Array>;
  for (const [sort, order] of Object.entries(orders) as Array<[FleetSort, Int32Array]>) {
    byLayer[sort] = split(order, layerByRank, c.layerCount);
    byHealth[sort] = split(order, healthByRank, healthCount);
    const position = new Int32Array(n);
    for (let at = 0; at < order.length; at++) position[order[at] ?? 0] = at;
    positions[sort] = position;
  }

  const starts = new Int32Array(n);
  const ordered: string[] = new Array<string>(n);
  let offset = 0;
  for (let r = 0; r < n; r++) {
    const text = searches[byRank[r] ?? 0] ?? '';
    starts[r] = offset;
    offset += text.length + LINE.length;
    ordered[r] = text;
  }
  return { byRank, orders, byLayer, byHealth, positions, haystack: ordered.join(LINE), starts };
}

/** An order split by a small key per rank (category, health), each part keeping the order. */
function split(order: Int32Array, keyByRank: ArrayLike<number>, keys: number): Int32Array[] {
  const sizes = new Int32Array(keys);
  for (const r of order) {
    const k = keyByRank[r] ?? 0;
    sizes[k] = (sizes[k] ?? 0) + 1;
  }
  const parts = Array.from({ length: keys }, (_, k) => new Int32Array(sizes[k] ?? 0));
  const filled = new Int32Array(keys);
  for (const r of order) {
    const k = keyByRank[r] ?? 0;
    const part = parts[k];
    if (part === undefined) continue;
    part[filled[k] ?? 0] = r;
    filled[k] = (filled[k] ?? 0) + 1;
  }
  return parts;
}

/** REQ-PERF-006: parts of one order (categories, health states) merged back into that order by position. */
export function mergeByPosition(parts: readonly Int32Array[], position: Int32Array): Int32Array {
  if (parts.length === 1) return parts[0] ?? new Int32Array(0);
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Int32Array(total);
  const at = new Int32Array(parts.length);
  for (let i = 0; i < total; i++) {
    let best = -1;
    let bestPos = Number.MAX_SAFE_INTEGER;
    for (let k = 0; k < parts.length; k++) {
      const part = parts[k];
      const j = at[k] ?? 0;
      if (part === undefined || j >= part.length) continue;
      const pos = position[part[j] ?? 0] ?? 0;
      if (pos < bestPos) {
        bestPos = pos;
        best = k;
      }
    }
    const part = parts[best];
    if (part === undefined) break;
    out[i] = part[at[best] ?? 0] ?? 0;
    at[best] = (at[best] ?? 0) + 1;
  }
  return out;
}

/** The buffers of a result, to transfer rather than copy across a worker boundary. */
export function transferables(o: FleetOrders): ArrayBuffer[] {
  const out = [o.byRank.buffer, o.starts.buffer];
  for (const order of Object.values(o.orders)) out.push(order.buffer);
  for (const parts of Object.values(o.byLayer)) for (const p of parts) out.push(p.buffer);
  for (const parts of Object.values(o.byHealth)) for (const p of parts) out.push(p.buffer);
  for (const position of Object.values(o.positions)) out.push(position.buffer);
  return out.filter((b): b is ArrayBuffer => b instanceof ArrayBuffer);
}
