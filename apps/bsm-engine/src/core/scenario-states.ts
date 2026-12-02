// REQ-BSM-003 (ADR-082) — what a what-if does to every component between the failed ones and the business services. Pure.
// Each component's state comes from its dependencies (DependencyEdge: `from` needs `to`), grouped by relationship type:
// - several targets of a type whose targets are alternatives (GRAPH.impactRedundantEdgeTypes: hosted_on, power feeds,
//   uplinks) form one group, down only when every target is down and degraded while any is;
// - every other target is needed on its own (an application's services, a container's parts, a cluster's databases);
// - a dependency on an observed connection (GRAPH.impactObservedTargetTypes: a listening service a host was seen
//   talking to) makes the dependant degraded at worst: it lost one of the services it uses, it did not stop;
// - a member of a content group (a database of a cluster) may run on any of its group's hosts: the cluster fails it
//   over, so its own hosted_on targets are joined by the cluster's.
// The component takes the worst of its groups. A dependency the scenario does not reach keeps its live state when that
// is down or degraded and otherwise counts as serving: a what-if predicts the scenario's effect, so a component nobody
// has observed yet does not make its dependants look degraded.
import { BSM, GRAPH } from '@openmap/constants';
import type { Health } from './propagate.js';

export type DependencyEdge = {
  from: string;
  to: string;
  type: string;
  /** The target's CI type. */
  toType: string;
  /** The target's live health when the read carried it (ADR-083); a target outside the closure is judged by it. */
  toHealth?: Health | null;
};

const ALTERNATIVES = new Set<string>(GRAPH.impactRedundantEdgeTypes);
const OBSERVED = new Set<string>(GRAPH.impactObservedTargetTypes);

function rank(h: Health): number {
  return BSM.healthSeverity.indexOf(h);
}

function worst(a: Health, b: Health): Health {
  return rank(a) >= rank(b) ? a : b;
}

/** A dependency's state outside the scenario's reach: its live state when it is known to be down or degraded. */
export function outsideState(live: Health | undefined): Health {
  return live === 'down' || live === 'degraded' ? live : 'healthy';
}

/** The state a group of alternatives gives its dependant. */
function alternativesState(states: readonly Health[]): Health {
  if (states.length === 0) return 'healthy';
  if (states.every((s) => s === 'down')) return 'down';
  return states.some((s) => s === 'down' || s === 'degraded') ? 'degraded' : 'healthy';
}

/** What losing one needed dependency does to its dependant: an observed connection only degrades it. */
function neededState(state: Health, observed: boolean): Health {
  return observed && state === 'down' ? 'degraded' : state;
}

interface Target {
  id: string;
  observed: boolean;
}

/** Dependencies by dependant, then by relationship type; content members gain their group's hosts as alternatives. */
function dependencies(edges: readonly DependencyEdge[]): Map<string, Map<string, Target[]>> {
  const deps = new Map<string, Map<string, Target[]>>();
  const add = (from: string, type: string, target: Target): void => {
    let byType = deps.get(from);
    if (byType === undefined) deps.set(from, (byType = new Map<string, Target[]>()));
    const targets = byType.get(type);
    if (targets === undefined) byType.set(type, [target]);
    else if (!targets.some((t) => t.id === target.id)) targets.push(target);
  };
  for (const e of edges) add(e.from, e.type, { id: e.to, observed: OBSERVED.has(e.toType) });
  for (const e of edges) {
    if (e.type !== GRAPH.impactContentEdgeType) continue;
    const member = deps.get(e.to);
    const group = deps.get(e.from);
    if (member === undefined || group === undefined) continue;
    for (const [type, targets] of [...group]) {
      if (!ALTERNATIVES.has(type) || !member.has(type)) continue;
      for (const t of targets) add(e.to, type, t);
    }
  }
  return deps;
}

/**
 * Every affected component's state under the scenario: `roots` hold the condition; `ids` are the components it may
 * reach (the impact closure); the others keep `outsideState`. Repeated in the closure's order until nothing changes,
 * since a component's dependencies are not always nearer the roots than it is. A pass skips a component none of whose
 * dependencies changed since it was last worked out (ADR-083): it would come out the same, so the result is the
 * full passes' result, at a fraction of the work on a wide closure.
 */
export function scenarioStates(
  roots: ReadonlyMap<string, Health>,
  ids: Iterable<string>,
  edges: readonly DependencyEdge[],
  live: ReadonlyMap<string, Health>,
): Map<string, Health> {
  const deps = dependencies(edges);
  const state = new Map<string, Health>(roots);
  const pending = [...new Set(ids)].filter((id) => !roots.has(id));
  const stateOf = (id: string): Health => state.get(id) ?? outsideState(live.get(id));
  // Who to look at again when a component changes: its dependants among the pending.
  const dependants = new Map<string, string[]>();
  for (const id of pending)
    for (const targets of (deps.get(id) ?? new Map<string, Target[]>()).values())
      for (const t of targets) {
        const list = dependants.get(t.id);
        if (list === undefined) dependants.set(t.id, [id]);
        else list.push(id);
      }
  const dirty = new Set<string>(pending);
  for (let pass = 0; dirty.size > 0 && pass <= pending.length; pass++) {
    for (const id of pending) {
      if (!dirty.delete(id)) continue;
      let next: Health = 'healthy';
      for (const [type, targets] of deps.get(id) ?? []) {
        if (ALTERNATIVES.has(type))
          next = worst(next, alternativesState(targets.map((t) => neededState(stateOf(t.id), t.observed))));
        else for (const t of targets) next = worst(next, neededState(stateOf(t.id), t.observed));
      }
      if (state.get(id) !== next) {
        state.set(id, next);
        for (const d of dependants.get(id) ?? []) dirty.add(d);
      }
    }
  }
  return state;
}
