// T-681 REQ-PERF-006 — the fleet snapshot's orders computed from columns (fleet-order.ts, the worker's code) are the
// table's orders: on random rows, every sort key's order equals sorting the ranked rows with the table's comparator
// (a measure highest first with no value last, health worst first, name by collation with the id as tie-break), the
// per-category orders are those orders filtered, and the haystack holds each row's search text at its start.
// T-684: a page through the candidate orders (REQ-PERF-006) equals filtering and sorting every row, for category,
// health and text filters alone and together, at several offsets.
import { FLEET_SORTS } from '@openmap/contracts';
import { describe, expect, it } from 'vitest';
import { fleetComparator, pageFleet, prepareSnapshot, type FleetFilter, type FleetRowView } from './telemetry.service.js';

const LAYERS = ['hardware', 'virtualization', 'network_security'] as const;
const HEALTH = ['healthy', 'degraded', 'down', 'unknown'] as const;
const ROWS = 600;
const PERCENT = 100;
const NONE_EVERY = 4;

/** A deterministic pseudo-random sequence, so the test is stable. */
function sequence(seed: number): () => number {
  let x = seed;
  return () => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return x / 2147483648;
  };
}

function rows(): Array<Omit<FleetRowView, 'rank'>> {
  const next = sequence(7);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T;
  const measure = (): number | null => (Math.floor(next() * NONE_EVERY) === 0 ? null : Math.floor(next() * PERCENT));
  return Array.from({ length: ROWS }, (_, i) => {
    const name = pick(['srv', 'Srv', 'host', 'vm', 'sw']) + '-' + String(Math.floor(next() * ROWS));
    return {
      ciId: 'ci-' + String(i).padStart(4, '0'),
      name,
      ciName: name,
      code: 'C-' + String(i),
      type: 'host',
      layer: pick(LAYERS),
      site: pick(['RYD', 'JED', null]),
      address: null,
      health: pick(HEALTH),
      cpu: measure(),
      memory: measure(),
      iops: measure(),
      throughput: measure(),
      apdex: measure(),
      observedAt: null,
      search: name.toLowerCase(),
    };
  });
}

describe('fleet orders from columns', () => {
  it('order every sort key as the table comparator does', () => {
    const s = prepareSnapshot(rows(), new Date());
    const ranked = [...s.rows];
    const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });
    const byName = [...ranked].sort((a, b) => collator.compare(a.name, b.name) || (a.ciId < b.ciId ? -1 : 1));
    expect(byName.map((r) => r.rank)).toEqual(ranked.map((_, i) => i));
    for (const sort of FLEET_SORTS) {
      const expected = [...ranked].sort(fleetComparator(sort)).map((r) => r.rank);
      expect([...(s.sorted.get(sort) ?? [])], sort).toEqual(expected);
      for (const layer of LAYERS) {
        const part = [...(s.sortedByLayer.get(sort)?.get(layer) ?? [])];
        expect(part, sort + ' ' + layer).toEqual(expected.filter((rank) => s.rows[rank]?.layer === layer));
      }
    }
  });

  it('puts each row search text at its start in rank order', () => {
    const s = prepareSnapshot(rows(), new Date());
    for (const row of s.rows) expect(s.haystack.startsWith(row.search, s.starts[row.rank])).toBe(true);
  });

  it('T-684 pages through candidate orders exactly as a full sort and filter would', () => {
    const s = prepareSnapshot(rows(), new Date());
    const filters: FleetFilter[] = [
      { layers: ['virtualization', 'network_security'], health: null, text: null },
      { layers: null, health: ['down', 'degraded'], text: null },
      { layers: ['hardware'], health: ['healthy'], text: 'srv' },
      { layers: null, health: null, text: 'host-1' },
      { layers: ['virtualization'], health: ['unknown', 'down'], text: null },
    ];
    const pageSize = 25;
    for (const f of filters) {
      for (const sort of FLEET_SORTS) {
        const expected = [...s.rows]
          .filter((r) => (f.layers === null || f.layers.includes(r.layer)) && (f.health === null || f.health.includes(r.health)) && (f.text === null || r.search.includes(f.text)))
          .sort(fleetComparator(sort))
          .map((r) => r.ciId);
        for (const offset of [0, pageSize, pageSize * 4]) {
          const page = pageFleet(s, f, sort, pageSize, offset);
          expect(page.items.map((r) => r.ciId), JSON.stringify(f) + ' ' + sort + ' ' + String(offset)).toEqual(expected.slice(offset, offset + pageSize));
          expect(page.total).toBe(expected.length);
        }
      }
    }
  });
});
