// T-009 REQ-BSM-003 — what-if state propagation over the closure's dependencies.
import { describe, expect, it } from 'vitest';
import type { ImpactScenario } from '@openmap/contracts';
import type { GraphRepository, ImpactNode, ImpactResult } from '@openmap/graph';
import type { Health, ServiceModel } from './propagate.js';
import { outsideState, scenarioStates, type DependencyEdge } from './scenario-states.js';
import { simulate, type ServiceFacts } from './simulate.js';

const h = (entries: Array<[string, Health]>) => new Map<string, Health>(entries);
const e = (from: string, to: string, type: string, toType = 'application'): DependencyEdge => ({
  from,
  to,
  type,
  toType,
});

describe('scenarioStates', () => {
  // app -depends_on-> cluster -hosted_on-> host1 | host2
  const edges = [
    e('app', 'cluster', 'depends_on'),
    e('cluster', 'host1', 'hosted_on'),
    e('cluster', 'host2', 'hosted_on'),
  ];
  const ids = ['cluster', 'app'];

  it('a cluster on two hosts is degraded when one fails, and so is what needs it', () => {
    const s = scenarioStates(h([['host1', 'down']]), ids, edges, h([]));
    expect(s.get('cluster')).toBe('degraded');
    expect(s.get('app')).toBe('degraded');
  });
  it('a cluster whose every host fails is down, and so is what needs it', () => {
    const s = scenarioStates(
      h([
        ['host1', 'down'],
        ['host2', 'down'],
      ]),
      ids,
      edges,
      h([]),
    );
    expect(s.get('cluster')).toBe('down');
    expect(s.get('app')).toBe('down');
  });
  it('every target of a dependency that is not an alternative is needed', () => {
    const deps = [e('app', 'db', 'depends_on'), e('app', 'queue', 'depends_on')];
    expect(scenarioStates(h([['db', 'down']]), ['app'], deps, h([])).get('app')).toBe('down');
  });
  it('losing an observed connection degrades the dependant but does not stop it', () => {
    // A host seen talking to the monitoring server's listener, and an application running on that host only.
    const deps = [
      e('host', 'mon:10051', 'depends_on', 'listening_service'),
      e('app', 'host', 'runs_on', 'host'),
    ];
    const s = scenarioStates(h([['mon:10051', 'down']]), ['host', 'app'], deps, h([]));
    expect(s.get('host')).toBe('degraded');
    expect(s.get('app')).toBe('degraded');
  });
  it('a clustered database fails over to its cluster’s other host', () => {
    // The database was discovered on node 1 only; its cluster runs on both nodes.
    const deps = [
      e('db', 'node1', 'hosted_on', 'host'),
      e('cluster', 'node1', 'hosted_on', 'host'),
      e('cluster', 'node2', 'hosted_on', 'host'),
      e('cluster', 'db', 'member_of', 'database'),
      e('app', 'cluster', 'depends_on', 'database_cluster'),
    ];
    const one = scenarioStates(h([['node1', 'down']]), ['db', 'cluster', 'app'], deps, h([]));
    expect(one.get('db')).toBe('degraded');
    expect(one.get('cluster')).toBe('degraded');
    expect(one.get('app')).toBe('degraded');
    const both = scenarioStates(
      h([
        ['node1', 'down'],
        ['node2', 'down'],
      ]),
      ['db', 'cluster', 'app'],
      deps,
      h([]),
    );
    expect(both.get('app')).toBe('down');
    // The database itself lost: the cluster cannot serve it, whichever node is up.
    expect(scenarioStates(h([['db', 'down']]), ['cluster', 'app'], deps, h([])).get('app')).toBe('down');
  });
  it('a dependency the scenario does not reach counts as serving unless it is known to be down or degraded', () => {
    const deps = [e('app', 'db', 'depends_on'), e('app', 'cache', 'depends_on')];
    expect(scenarioStates(h([]), ['app'], deps, h([['db', 'unknown']])).get('app')).toBe('healthy');
    expect(scenarioStates(h([]), ['app'], deps, h([['cache', 'degraded']])).get('app')).toBe('degraded');
    expect(outsideState(undefined)).toBe('healthy');
    expect(outsideState('down')).toBe('down');
  });
  it('the failed components keep the condition, and a dependency cycle settles', () => {
    const cyclic = [e('a', 'b', 'depends_on'), e('b', 'a', 'depends_on'), e('b', 'root', 'depends_on')];
    const s = scenarioStates(h([['root', 'degraded']]), ['root', 'a', 'b'], cyclic, h([]));
    expect(s.get('root')).toBe('degraded');
    expect(s.get('a')).toBe('degraded');
    expect(s.get('b')).toBe('degraded');
  });
});

describe('simulate over the dependency edges', () => {
  const tenantId = '9b2c6a7e-0f6d-4c0b-9d7e-2a1f3b4c5d6e';
  const node = (id: string, type: ImpactNode['ci']['type'], depth: number, path: string[]): ImpactNode => ({
    ci: { id, tenantId, type, tier: type === 'business_service' ? 1 : null },
    depth,
    path,
  });
  const scenario = (failedCiIds: string[], honourRedundancy = true): ImpactScenario => ({
    id: tenantId,
    tenantId,
    name: 'probe',
    kind: 'failed',
    origin: 'user',
    failedCiIds,
    options: { maxDepth: 0, honourRedundancy, includeSharedServices: true, at: null },
    createdBy: 'syed',
    createdAt: '2026-12-02T00:00:00Z',
    changeRef: null,
  });
  const facts = new Map<string, ServiceFacts>([
    [
      'aml',
      {
        serviceCiId: 'aml',
        name: 'AML screening',
        tier: 1,
        usersAffected: null,
        revenuePerHour: null,
        sla: null,
        recovery: null,
      },
    ],
  ]);
  /** A repository whose impact walks and read-only queries answer from the given tables. */
  const repoOf = (
    walks: Record<string, ImpactResult>,
    groups: Array<Record<string, unknown>>,
    edges: DependencyEdge[],
  ): GraphRepository =>
    ({
      impact: async (_t: string, rootId: string) =>
        walks[rootId] ?? { rootId, nodes: [], services: [], durationMs: 0 },
      readOnly: async (text: string) => (text.includes('AS groupId') ? groups : edges),
    }) as unknown as GraphRepository;

  // database db1 -member_of-> cluster; app -depends_on-> cluster; aml -part_of_service-> app
  const fromCluster: ImpactResult = {
    rootId: 'cluster',
    nodes: [
      node('app', 'application', 1, ['cluster', 'app']),
      node('aml', 'business_service', 2, ['cluster', 'app', 'aml']),
    ],
    services: [node('aml', 'business_service', 2, ['cluster', 'app', 'aml'])],
    durationMs: 0,
  };
  const graphEdges = [
    e('cluster', 'db1', 'member_of'),
    e('app', 'cluster', 'depends_on'),
    e('aml', 'app', 'part_of_service'),
  ];

  it('a failed database takes its cluster, the application on it and the service down', async () => {
    const repo = repoOf(
      { cluster: fromCluster },
      [{ member: 'db1', groupId: 'cluster', groupType: 'database_cluster' }],
      graphEdges,
    );
    const sim = await simulate(repo, {
      scenario: scenario(['db1']),
      severity: 'down',
      health: h([]),
      models: new Map(),
      facts,
      outageMinutes: 30,
    });
    expect(sim.services).toHaveLength(1);
    expect(sim.services[0]?.predicted).toBe('down');
    expect(sim.services[0]?.path[0]).toBe('db1');
    expect(sim.totals.servicesDown).toBe(1);
  });
  it('components nobody has observed yet do not make the service look degraded', async () => {
    // The service is reached, but through a host whose cluster still has a second host serving.
    const walk: ImpactResult = {
      rootId: 'host1',
      nodes: [
        node('cluster', 'database_cluster', 1, ['host1', 'cluster']),
        node('app', 'application', 2, ['host1', 'cluster', 'app']),
        node('aml', 'business_service', 3, ['host1', 'cluster', 'app', 'aml']),
      ],
      services: [node('aml', 'business_service', 3, ['host1', 'cluster', 'app', 'aml'])],
      durationMs: 0,
    };
    const edges = [
      e('cluster', 'host1', 'hosted_on'),
      e('cluster', 'host2', 'hosted_on'),
      e('app', 'cluster', 'depends_on'),
      e('aml', 'app', 'part_of_service'),
    ];
    const live = h([
      ['host2', 'unknown'],
      ['cluster', 'unknown'],
      ['app', 'unknown'],
      ['aml', 'unknown'],
    ]);
    const one = await simulate(repoOf({ host1: walk }, [], edges), {
      scenario: scenario(['host1']),
      severity: 'down',
      health: live,
      models: new Map(),
      facts,
      outageMinutes: 30,
    });
    expect(one.services[0]?.predicted).toBe('degraded');
    const both = await simulate(repoOf({ host1: walk }, [], edges), {
      scenario: scenario(['host1', 'host2']),
      severity: 'down',
      health: live,
      models: new Map(),
      facts,
      outageMinutes: 30,
    });
    expect(both.services[0]?.predicted).toBe('down');
    // The other host is outside the closure: its live state comes from the caller, and it is already down.
    const loadHealth = async (ids: readonly string[]) =>
      new Map<string, Health>(ids.filter((id) => id === 'host2').map((id) => [id, 'down']));
    const already = await simulate(repoOf({ host1: walk }, [], edges), {
      scenario: scenario(['host1']),
      severity: 'down',
      health: h([]),
      models: new Map(),
      facts,
      outageMinutes: 30,
      loadHealth,
    });
    expect(already.services[0]?.predicted).toBe('down');
  });
  it('a redundancy model decides over its members, and the parts it leaves out are still needed', async () => {
    const walk: ImpactResult = {
      rootId: 'db1',
      nodes: [node('aml', 'business_service', 1, ['db1', 'aml'])],
      services: [node('aml', 'business_service', 1, ['db1', 'aml'])],
      durationMs: 0,
    };
    const edges = [
      e('aml', 'db1', 'part_of_service'),
      e('aml', 'db2', 'part_of_service'),
      e('aml', 'web', 'part_of_service'),
    ];
    const models = new Map<string, ServiceModel>([
      ['aml', { serviceCiId: 'aml', groups: [{ name: 'db', memberCiIds: ['db1', 'db2'], minHealthy: 1 }] }],
    ]);
    const pair = await simulate(repoOf({ db1: walk }, [], edges), {
      scenario: scenario(['db1']),
      severity: 'down',
      health: h([]),
      models,
      facts,
      outageMinutes: 30,
    });
    expect(pair.services[0]?.predicted).toBe('degraded');
    const web = await simulate(repoOf({ db1: walk }, [], edges), {
      scenario: scenario(['db1']),
      severity: 'down',
      health: h([['web', 'down']]),
      models,
      facts,
      outageMinutes: 30,
    });
    expect(web.services[0]?.predicted).toBe('down');
  });
  it('without redundancy every reached service takes the condition', async () => {
    const repo = repoOf(
      { cluster: fromCluster },
      [{ member: 'db1', groupId: 'cluster', groupType: 'database_cluster' }],
      graphEdges,
    );
    const sim = await simulate(repo, {
      scenario: scenario(['db1'], false),
      severity: 'degraded',
      health: h([]),
      models: new Map(),
      facts,
      outageMinutes: 30,
    });
    expect(sim.services[0]?.predicted).toBe('degraded');
  });
});
