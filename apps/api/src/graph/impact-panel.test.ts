// T-690 REQ-DEP-001 REQ-PERF-002 (ADR-083) — the Dependencies impact panel asks the What-if engine: the focus CI fails as
// an unsaved scenario, every node takes the state the engine predicts, the services are the simulation's, and a
// downstream walk (what the root depends on) is left unaffected without asking the engine.
import { describe, expect, it, vi } from 'vitest';
import { GRAPH } from '@openmap/constants';
import type { ImpactNode } from '@openmap/graph';
import type { CiRecord } from '../ci/ci.types.js';
import { GraphQueryService, panelNodes, panelScenario } from './graph.service.js';
import type { AffectedServiceView, PredictedState } from './graph.types.js';

const tenantId = '7d1c3f6e-3a64-4c43-9a55-2f0a8f0f4a11';

function node(id: string, type: ImpactNode['ci']['type'], depth: number, path: string[]): ImpactNode {
  return { ci: { id, tenantId, type, tier: null }, depth, path };
}

const root = { id: 'host-a', tenantId, type: 'host', displayName: 'db-host-a' } as unknown as CiRecord;

describe('panelScenario', () => {
  it('fails the focus CI as a what-if would, redundancy honoured, at the asked time and depth', () => {
    const s = panelScenario(tenantId, root, 4, '2026-12-01T00:00:00.000Z');
    expect(s.failedCiIds).toEqual(['host-a']);
    expect(s.kind).toBe(GRAPH.impactPanelCondition);
    expect(s.options).toEqual({ maxDepth: 4, honourRedundancy: true, includeSharedServices: true, at: '2026-12-01T00:00:00.000Z' });
    expect(s.runbook).toBeNull();
  });
});

describe('panelNodes', () => {
  it('joins the walk and the closure once each, with the engine state of every node', () => {
    const walk = [node('vm-1', 'vm', 1, ['host-a', 'vm-1'])];
    const closure = new Map([
      ['vm-1', node('vm-1', 'vm', 1, ['host-a', 'vm-1'])],
      ['cluster', node('cluster', 'database_cluster', 2, ['db', 'cluster'])],
    ]);
    const states: Record<string, PredictedState> = { 'vm-1': 'degraded', cluster: 'down' };
    const out = panelNodes(walk, closure, (id) => states[id] ?? 'unaffected');
    expect(out).toEqual([
      { ciId: 'vm-1', depth: 1, predicted: 'degraded', path: ['host-a', 'vm-1'] },
      { ciId: 'cluster', depth: 2, predicted: 'down', path: ['db', 'cluster'] },
    ]);
  });
});

describe('GraphQueryService.impact', () => {
  const service: AffectedServiceView = {
    service: { id: 'svc', displayName: 'Payments' } as unknown as CiRecord,
    tier: 1,
    predicted: 'degraded',
    path: ['host-a', 'vm-1', 'svc'],
    usersAffected: 10,
    revenueAtRiskPerHour: null,
    slaBudgetRemainingMinutes: null,
    recovery: null,
  };
  const make = (closureSize = 1) => {
    const walk = vi.fn(async () => ({ rootId: 'host-a', nodes: [node('nic', 'interface', 1, ['host-a', 'nic'])], services: [], durationMs: 1 }));
    const nodes = new Map([['vm-1', node('vm-1', 'vm', 1, ['host-a', 'vm-1'])]]);
    for (let i = 1; i < closureSize; i++) nodes.set('h' + String(i), node('h' + String(i), 'host', 2, ['host-a', 'vm-1', 'h' + String(i)]));
    const closure = vi.fn(async () => ({ nodes, serviceIds: new Set<string>() }));
    const predictStates = vi.fn(async () => ({
      simulation: { services: [] },
      closure: { nodes, serviceIds: new Set<string>() },
      predictedOf: (id: string): PredictedState => (id === 'vm-1' ? 'degraded' : id === 'host-a' ? 'down' : 'unaffected'),
    }));
    const serviceViews = vi.fn(async () => [service]);
    const svc = new GraphQueryService(
      { repo: { impact: walk } } as never,
      { ci: async () => root } as never,
      {} as never,
      { factsFor: async () => new Map(), healthMap: async () => new Map() } as never,
      { closure, predictStates, serviceViews } as never,
      {} as never,
    );
    return { svc, walk, predictStates };
  };

  it('upstream: draws the engine closure with its states and lists the simulation services', async () => {
    const { svc, walk, predictStates } = make();
    const r = await svc.impact(tenantId, 'host-a', 'upstream', 0, null);
    expect(walk).not.toHaveBeenCalled();
    expect(predictStates).toHaveBeenCalledOnce();
    expect(r.nodes).toEqual([{ ciId: 'vm-1', depth: 1, predicted: 'degraded', path: ['host-a', 'vm-1'] }]);
    expect(r.services).toEqual([service]);
    expect(r.deferred).toBe(false);
  });

  it('defers a closure wider than the inline bound until the caller asks for it (REQ-PERF-002)', async () => {
    const wide = GRAPH.impactPanelInlineMaxNodes + 1;
    const { svc, predictStates } = make(wide);
    const r = await svc.impact(tenantId, 'host-a', 'upstream', 0, null, false);
    expect(predictStates).not.toHaveBeenCalled();
    expect(r.deferred).toBe(true);
    expect(r.nodes).toHaveLength(wide);
    expect(new Set(r.nodes.map((n) => n.predicted))).toEqual(new Set(['at_risk']));
    const full = await svc.impact(tenantId, 'host-a', 'upstream', 0, null, true);
    expect(predictStates).toHaveBeenCalledOnce();
    expect(full.deferred).toBe(false);
    expect(full.nodes.find((n) => n.ciId === 'vm-1')?.predicted).toBe('degraded');
  });

  it('downstream: what the root depends on is unaffected, and the engine is not asked', async () => {
    const { svc, walk, predictStates } = make();
    const r = await svc.impact(tenantId, 'host-a', 'downstream', 0, null);
    expect(predictStates).not.toHaveBeenCalled();
    expect(walk).toHaveBeenCalledOnce();
    expect(r.nodes.map((n) => n.predicted)).toEqual(['unaffected']);
    expect(r.services).toEqual([]);
  });

  it('both ways: the walk joins the closure, and a node off the closure is unaffected', async () => {
    const { svc } = make();
    const r = await svc.impact(tenantId, 'host-a', 'both', 0, null);
    expect(r.nodes.map((n) => [n.ciId, n.predicted])).toEqual([
      ['nic', 'unaffected'],
      ['vm-1', 'degraded'],
    ]);
  });
});
