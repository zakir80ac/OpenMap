// T-673 REQ-UI-017 REQ-UI-023 (ADR-080) — the Insights+ dashboard specs: one per contract dashboard in contract order,
// distinct slugs, chart names unique across all of them (charts are found by name), every chart on a dataset that is
// provisioned, every row of the layout filled, and every dataset exposing tenant_id for the guest token's filter.
import { ANALYTICS } from '@openmap/constants';
import { ANALYTICS_DASHBOARDS } from '@openmap/contracts';
import { describe, expect, it } from 'vitest';
import { dashboardSpecs, datasetSpecs, positionJson } from './analytics.service.js';

describe('Insights+ dashboard specs', () => {
  const boards = dashboardSpecs();
  const datasets = datasetSpecs('openmap');

  it('gives every contract dashboard its own slug, in contract order', () => {
    expect(boards.map((b) => b.id)).toEqual([...ANALYTICS_DASHBOARDS]);
    expect(new Set(boards.map((b) => b.slug)).size).toBe(boards.length);
    expect(boards[0]?.slug).toBe(ANALYTICS.dashboardSlug);
  });

  it('names every chart once and puts it on a provisioned dataset', () => {
    const names = boards.flatMap((b) => b.charts.map((c) => c.name));
    expect(new Set(names).size).toBe(names.length);
    const known = new Set(datasets.map((d) => d.name));
    for (const chart of boards.flatMap((b) => b.charts)) expect(known.has(chart.dataset), chart.name).toBe(true);
  });

  it('fills every row of every dashboard', () => {
    for (const board of boards) {
      const layout = positionJson(board.charts.map((c, i) => ({ id: i + 1, name: c.name, width: c.width })));
      const rows = (layout['GRID_ID'] as { children: string[] }).children;
      for (const row of rows) {
        const width = (layout[row] as { children: string[] }).children.reduce((sum, key) => sum + (layout[key] as { meta: { width: number } }).meta.width, 0);
        expect(width, board.id + ' ' + row).toBe(ANALYTICS.gridColumns);
      }
    }
  });

  it('exposes tenant_id from every virtual dataset', () => {
    for (const d of datasets.filter((x) => x.sql !== null)) expect(d.sql, d.name).toMatch(/\btenant_id\b/u);
  });
});
