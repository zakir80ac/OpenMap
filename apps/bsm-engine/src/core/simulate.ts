// REQ-BSM-003 — impact simulation: applies a scenario's condition to the graph's upstream closure and
// predicts each business service's state through the redundancy-aware propagation rules.
// - The closure is walked from every failed component, and from the database cluster of a failed database
//   (GRAPH.impactContentMemberTypes), since a cluster cannot serve the database it lost.
// - With redundancy honoured, every component of the closure takes the state its dependencies give it
//   (scenario-states.ts: alternatives such as a cluster's hosts hold each other up, anything else is needed), so an
//   application whose only database cluster fails is down, not merely "unknown".
// - A service with a redundancy model takes its groups' state over those component states, together with every
//   dependency the model leaves out; a service without one takes the state its dependencies give it like any other.
import { BSM, GRAPH } from '@openmap/constants';
import type { ImpactScenario, ImpactSimulation } from '@openmap/contracts';
import {
  contentGroupsQuery,
  dependencyEdgeGroupsQueries,
  type DependencyGroupEntry,
  type GraphRepository,
  type ImpactNode,
} from '@openmap/graph';
import { propagate, type Health, type ServiceModel } from './propagate.js';
import { outsideState, scenarioStates, type DependencyEdge } from './scenario-states.js';
import { remainingAfterOutage, type SlaStatus } from './sla.js';

/** How a condition lands on the component it is applied to. `at_risk` leaves the graph state unchanged. */
export type ConditionSeverity = 'down' | 'degraded' | 'at_risk';

export interface ServiceFacts {
  serviceCiId: string;
  name: string;
  tier: number;
  usersAffected: number | null;
  revenuePerHour: { amount: number; currency: string } | null;
  sla: SlaStatus | null;
  /** Recovery estimate supplied by the service owner or the runbook catalogue. */
  recovery: { description: string; estimatedMinutes: number } | null;
}

export interface SimulationInputs {
  scenario: ImpactScenario;
  severity: ConditionSeverity;
  /** Current health of every CI the closure may touch. */
  health: ReadonlyMap<string, Health>;
  models: ReadonlyMap<string, ServiceModel>;
  facts: ReadonlyMap<string, ServiceFacts>;
  /** Expected outage duration for SLA arithmetic, minutes. */
  outageMinutes: number;
  /** The closure when the caller has already walked it (scenarioClosure); walked here otherwise. */
  closure?: ScenarioClosure;
  /** Reads the live health of dependencies outside the closure; without it they count as serving. */
  loadHealth?: (ids: readonly string[]) => Promise<ReadonlyMap<string, Health>>;
  /** The closure's dependencies when the caller has already read them (dependencyEdges, ADR-083); read here otherwise. */
  edges?: readonly DependencyEdge[];
}

/** What a scenario reaches: every component upstream of its failed ones, and the business services among them. */
export interface ScenarioClosure {
  nodes: Map<string, ImpactNode>;
  serviceIds: Set<string>;
}

/**
 * Walks the upstream closure of every failed component, and of the content group (database cluster) of every failed
 * member (database): a cluster that loses a database cannot serve it, so what depends on the cluster is reached, with
 * the path starting at the database.
 */
export async function scenarioClosure(
  repo: GraphRepository,
  scenario: ImpactScenario,
): Promise<ScenarioClosure> {
  const nodes = new Map<string, ImpactNode>();
  const serviceIds = new Set<string>();
  const walk = async (rootId: string, prefix: readonly string[]): Promise<void> => {
    const result = await repo.impact(scenario.tenantId, rootId, {
      direction: 'upstream',
      maxDepth: scenario.options.maxDepth,
      asOf: scenario.options.at,
      edgeTypes: [],
    });
    const extend = (n: ImpactNode): ImpactNode =>
      prefix.length === 0 ? n : { ...n, depth: n.depth + prefix.length, path: [...prefix, ...n.path] };
    for (const n of result.nodes) if (!nodes.has(n.ci.id)) nodes.set(n.ci.id, extend(n));
    for (const s of result.services) {
      serviceIds.add(s.ci.id);
      if (!nodes.has(s.ci.id)) nodes.set(s.ci.id, extend(s));
    }
  };
  for (const rootId of scenario.failedCiIds) await walk(rootId, []);
  const groups = await readRows<{ member: string; groupId: string; groupType: ImpactNode['ci']['type'] }>(
    repo,
    contentGroupsQuery(scenario.tenantId, scenario.failedCiIds, scenario.options.at),
  );
  for (const g of groups) {
    if (scenario.failedCiIds.includes(g.groupId)) continue;
    if (!nodes.has(g.groupId))
      nodes.set(g.groupId, {
        ci: { id: g.groupId, tenantId: scenario.tenantId, type: g.groupType, tier: null },
        depth: 1,
        path: [g.member, g.groupId],
      });
    await walk(g.groupId, [g.member]);
  }
  return { nodes, serviceIds };
}

function predicted(
  state: Health,
  severity: ConditionSeverity,
): ImpactSimulation['services'][number]['predicted'] {
  if (severity === 'at_risk') return 'at_risk';
  if (state === 'down') return 'down';
  if (state === 'degraded' || state === 'unknown') return 'degraded';
  return 'unaffected';
}

export async function simulate(
  repo: GraphRepository,
  inputs: SimulationInputs,
  now: () => string = () => new Date().toISOString(),
): Promise<ImpactSimulation> {
  return (await simulateWithStates(repo, inputs, now)).simulation;
}

/**
 * The simulation and the state it gives every component (REQ-DEP-001, ADR-083): the Dependencies screen colours each
 * node of the closure with it, so the map, the What-if and the assistant predict alike. A component outside the
 * scenario's closure does not depend on a failed one, so the scenario leaves it unaffected.
 */
export interface SimulationWithStates {
  simulation: ImpactSimulation;
  /** The predicted state of a component under the scenario, in the vocabulary of the simulation's services. */
  predictedOf: (ciId: string) => ImpactSimulation['services'][number]['predicted'];
}

export async function simulateWithStates(
  repo: GraphRepository,
  inputs: SimulationInputs,
  now: () => string = () => new Date().toISOString(),
): Promise<SimulationWithStates> {
  const started = Date.now();
  const { scenario, severity } = inputs;
  // Every dependency of a reached business service (its parts, and anything else it depends on).
  const parts = new Map<string, Set<string>>();
  const { nodes: closure, serviceIds } = inputs.closure ?? (await scenarioClosure(repo, scenario));

  const direct: Health = severity === 'at_risk' ? 'healthy' : severity;
  // Hypothetical health of every component the scenario reaches (see the header); at-risk conditions change no state.
  let hypothetical = new Map<string, Health>();
  let liveOf: ReadonlyMap<string, Health> = inputs.health;
  if (severity !== 'at_risk') {
    const roots = new Map<string, Health>(scenario.failedCiIds.map((id) => [id, severity]));
    if (!scenario.options.honourRedundancy) for (const id of closure.keys()) roots.set(id, severity);
    const ids = [...closure.keys()];
    const edges = inputs.edges ?? (await dependencyEdges(repo, scenario.tenantId, closure, scenario.options.at));
    // Live state of the dependencies the scenario does not reach (a cluster's other host): carried by the edge read, and
    // read through the caller for any target it did not carry.
    const carried = new Map<string, Health>();
    for (const e of edges) if (e.toHealth !== undefined && e.toHealth !== null) carried.set(e.to, e.toHealth);
    let live: ReadonlyMap<string, Health> = carried.size === 0 ? inputs.health : new Map([...carried, ...inputs.health]);
    const outside = [...new Set(edges.map((e) => e.to))].filter((id) => !live.has(id) && !closure.has(id));
    if (inputs.loadHealth && outside.length > 0)
      live = new Map([...live, ...(await inputs.loadHealth(outside))]);
    hypothetical = scenarioStates(roots, ids, edges, live);
    liveOf = live;
    for (const e of edges) if (serviceIds.has(e.from)) partsOf(parts, e.from).add(e.to);
  }
  const stateOf = (id: string): Health => hypothetical.get(id) ?? outsideState(liveOf.get(id));

  const services: ImpactSimulation['services'] = [];
  for (const serviceId of serviceIds) {
    const model = inputs.models.get(serviceId);
    const facts = inputs.facts.get(serviceId);
    const node = closure.get(serviceId);
    if (!facts || !node) continue;
    let state: Health;
    if (severity === 'at_risk') state = direct;
    else if (!scenario.options.honourRedundancy) state = severity;
    else {
      // Without a redundancy model the service takes the state its dependencies give it (scenario-states.ts); with
      // one, the model decides over its members and every dependency it leaves out is needed on its own.
      if (!model) state = stateOf(serviceId);
      else {
        const modelled = new Set(model.groups.flatMap((g) => g.memberCiIds));
        state = propagate(model, new Map<string, Health>([...modelled].map((id) => [id, stateOf(id)]))).state;
        for (const dep of parts.get(serviceId) ?? [])
          if (!modelled.has(dep)) state = worse(state, stateOf(dep));
      }
    }
    const p = predicted(state, severity);
    const slaRemaining =
      facts.sla && p === 'down'
        ? remainingAfterOutage(facts.sla, inputs.outageMinutes)
        : facts.sla
          ? facts.sla.remainingMinutes
          : null;
    services.push({
      serviceCiId: serviceId,
      name: facts.name,
      tier: facts.tier,
      predicted: p,
      path: node.path,
      usersAffected: p === 'unaffected' ? 0 : facts.usersAffected,
      revenueAtRiskPerHour: facts.revenuePerHour,
      slaBudgetRemainingMinutes: slaRemaining,
      recovery: facts.recovery,
    });
  }
  services.sort((a, b) => rank(a.predicted) - rank(b.predicted) || a.tier - b.tier);

  const down = services.filter((s) => s.predicted === 'down');
  const degraded = services.filter((s) => s.predicted === 'degraded');
  // Revenue at risk comes from the services predicted down (all of it) or degraded (a share), in one currency: the
  // first such service's. A service that records none, or another currency, adds nothing; with none, it is null.
  const currency =
    [...down, ...degraded].find((s) => s.revenueAtRiskPerHour)?.revenueAtRiskPerHour?.currency ?? null;
  const at = (s: ImpactSimulation['services'][number]): number =>
    s.revenueAtRiskPerHour?.currency === currency ? s.revenueAtRiskPerHour.amount : 0;
  const revenue =
    down.reduce((a, s) => a + at(s), 0) + degraded.reduce((a, s) => a + at(s) * BSM.degradedRevenueFactor, 0);
  const simulation: ImpactSimulation = {
    id: cryptoId(),
    scenarioId: scenario.id,
    tenantId: scenario.tenantId,
    ranAt: now(),
    durationMs: Date.now() - started,
    failedCiIds: [...scenario.failedCiIds],
    // The applications the scenario changes: every one it reaches under an at-risk condition, else those it leaves
    // down or degraded (one that keeps running on a surviving node is not affected).
    affectedApplicationCiIds: [...closure.values()]
      .filter((n) => n.ci.type === 'application' || n.ci.type === 'application_component')
      .filter((n) => severity === 'at_risk' || stateOf(n.ci.id) === 'down' || stateOf(n.ci.id) === 'degraded')
      .map((n) => n.ci.id),
    services,
    totals: {
      servicesDown: down.length,
      servicesDegraded: degraded.length,
      usersAffected: services.reduce(
        (a, s) =>
          a + (s.predicted === 'unaffected' || s.predicted === 'at_risk' ? 0 : (s.usersAffected ?? 0)),
        0,
      ),
      revenueAtRiskPerHour: currency ? { amount: Math.round(revenue), currency } : null,
    },
    recommendations: [],
  };
  const failed = new Set(scenario.failedCiIds);
  const byService = new Map(services.map((s) => [s.serviceCiId, s.predicted]));
  const predictedOf = (ciId: string): ImpactSimulation['services'][number]['predicted'] => {
    if (failed.has(ciId)) return predicted(direct, severity);
    if (severity === 'at_risk') return closure.has(ciId) ? 'at_risk' : 'unaffected';
    if (!scenario.options.honourRedundancy) return closure.has(ciId) ? predicted(severity, severity) : 'unaffected';
    return byService.get(ciId) ?? (closure.has(ciId) ? predicted(stateOf(ciId), severity) : 'unaffected');
  };
  return { simulation, predictedOf };
}

function rank(p: ImpactSimulation['services'][number]['predicted']): number {
  return BSM.predictedOrder.indexOf(p);
}

function worse(a: Health, b: Health): Health {
  return BSM.healthSeverity.indexOf(a) >= BSM.healthSeverity.indexOf(b) ? a : b;
}

function partsOf(parts: Map<string, Set<string>>, serviceId: string): Set<string> {
  let set = parts.get(serviceId);
  if (set === undefined) {
    set = new Set<string>();
    parts.set(serviceId, set);
  }
  return set;
}

/**
 * Every dependency of the closure (dependencyEdgeGroupsQueries), read in id chunks side by side (ADR-083): a wide
 * closure's single statement was the slowest step of a what-if.
 */
export async function dependencyEdges(
  repo: GraphRepository,
  tenantId: string,
  closure: ReadonlyMap<string, ImpactNode>,
  asOf: string | null,
): Promise<DependencyEdge[]> {
  if (closure.size === 0) return [];
  const groupTypes = new Set<string>(GRAPH.impactContentGroupTypes);
  const nodes = [...closure.values()];
  const reads = dependencyEdgeGroupsQueries(
    tenantId,
    {
      dependants: nodes.map((n) => n.ci.id),
      services: nodes.filter((n) => n.ci.type === SERVICE_TYPE).map((n) => n.ci.id),
      groups: nodes.filter((n) => groupTypes.has(n.ci.type)).map((n) => n.ci.id),
    },
    asOf,
  );
  const rows = await Promise.all(
    reads.flatMap((q) =>
      chunked(q.params['ids'] as string[]).map((ids) =>
        readRows<{ from: string; deps: DependencyGroupEntry[] }>(repo, { text: q.text, params: { ...q.params, ids } }),
      ),
    ),
  );
  const edges: DependencyEdge[] = [];
  for (const row of rows.flat())
    for (const [to, type, toType, toHealth] of row.deps)
      edges.push({ from: row.from, to, type, toType, toHealth: isHealth(toHealth) ? toHealth : null });
  return edges;
}

/** Ids in chunks of at least GRAPH.dependencyReadChunk, at most GRAPH.dependencyReadParallelism of them. */
function chunked(ids: readonly string[]): string[][] {
  if (ids.length === 0) return [];
  const size = Math.max(GRAPH.dependencyReadChunk, Math.ceil(ids.length / GRAPH.dependencyReadParallelism));
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += size) chunks.push(ids.slice(i, i + size));
  return chunks;
}

const SERVICE_TYPE = 'business_service';

function isHealth(h: string | null): h is Health {
  return h !== null && (BSM.healthSeverity as readonly string[]).includes(h);
}

/** Rows of a read-only query; a repository without one (a test double) reads none. */
async function readRows<T extends Record<string, unknown>>(
  repo: GraphRepository,
  q: { text: string; params: Record<string, unknown> },
): Promise<T[]> {
  return typeof repo.readOnly === 'function' ? repo.readOnly<T>(q.text, q.params) : [];
}

function cryptoId(): string {
  return globalThis.crypto.randomUUID();
}
