// REQ-DEP-001 REQ-PERF-002 — dependency graph use cases: impact closure with predicted states, shortest path, and
// the layer summary merged with the caller's visibility preferences.
// The impact panel's states come from the What-if engine (ADR-083): the focus CI fails as an unsaved scenario, and
// every node and business service takes the state the engine gives it (redundancy honoured, a cluster's other node
// holding), so the map, the What-if screen and the assistant predict alike.
import { randomUUID } from 'node:crypto';
import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { GRAPH } from '@openmap/constants';
import { CI_LAYERS, type CiLayer, type ImpactScenario } from '@openmap/contracts';
import type { GraphRelationship, ImpactDirection, ImpactNode } from '@openmap/graph';
import { CI_REPOSITORY, type CiRepository } from '../ci/ci.repository.js';
import { CiService } from '../ci/ci.service.js';
import type { CiRecord, RelationshipRecord } from '../ci/ci.types.js';
import { GraphService as GraphClient } from '../db/graph.service.js';
import { ImpactService } from '../impact/impact.service.js';
import { BsmFactsService } from '../services/bsm-facts.service.js';
import { LAYER_PREFERENCES, type LayerPreferenceRepository } from './graph.repository.js';
import type { AffectedServiceView, ImpactNodeView, ImpactResultView, LayerSummaryView, PredictedState } from './graph.types.js';

/** Provenance for relationships known to the graph but not (yet) to Postgres. */
const GRAPH_SOURCE = { collectorId: 'graph', nodeId: 'memgraph', runId: 'memgraph', confidence: 1 } as const;

/** The unsaved scenario the impact panel asks the What-if engine about: the focus CI fails (ADR-083). */
export function panelScenario(tenantId: string, root: CiRecord, maxDepth: number, asOf: string | null): ImpactScenario {
  return {
    id: randomUUID(),
    tenantId,
    name: root.displayName,
    kind: GRAPH.impactPanelCondition,
    origin: GRAPH.impactPanelOrigin,
    failedCiIds: [root.id],
    options: { maxDepth, honourRedundancy: true, includeSharedServices: true, at: asOf },
    createdBy: GRAPH.impactPanelActor,
    createdAt: new Date().toISOString(),
    changeRef: null,
    runbook: null,
  };
}

/**
 * The nodes the panel draws: the walk in the asked direction, joined (upstream or both ways) by the nodes the scenario
 * reaches beyond it (a failed database's cluster and its dependants), each with the state the engine predicts.
 */
export function panelNodes(
  walk: readonly ImpactNode[],
  closure: ReadonlyMap<string, ImpactNode> | null,
  predictedOf: (ciId: string) => PredictedState,
): ImpactNodeView[] {
  const seen = new Set<string>();
  const out: ImpactNodeView[] = [];
  for (const n of [...walk, ...(closure?.values() ?? [])]) {
    if (seen.has(n.ci.id)) continue;
    seen.add(n.ci.id);
    out.push({ ciId: n.ci.id, depth: n.depth, predicted: predictedOf(n.ci.id), path: n.path });
  }
  return out;
}

@Injectable()
export class GraphQueryService {
  constructor(
    private readonly graph: GraphClient,
    private readonly cis: CiService,
    @Inject(CI_REPOSITORY) private readonly ciRepo: CiRepository,
    private readonly facts: BsmFactsService,
    private readonly impactModel: ImpactService,
    @Inject(LAYER_PREFERENCES) private readonly preferences: LayerPreferenceRepository,
  ) {}

  /**
   * What fails with the focus CI (ADR-083). Upstream, the walk is the What-if engine's own closure. Both ways, the
   * engine predicts the upstream half and the other nodes, which do not depend on the root, are unaffected.
   * Downstream, the nodes are what the root depends on: a failure does not travel to them, so the engine is not asked.
   * A closure wider than GRAPH.impactPanelInlineMaxNodes is predicted only with `predictWide` (REQ-PERF-002); without it
   * the result is `deferred` and every node and service but the root reads at_risk. A node's CI is not hydrated here;
   * the client loads the ones it selects.
   */
  async impact(tenantId: string, ciId: string, direction: ImpactDirection, maxDepth: number, asOf: string | null, predictWide = true): Promise<ImpactResultView> {
    const started = Date.now();
    const root = await this.cis.ci(tenantId, ciId, asOf);
    if (!root) throw new NotFoundException('CI ' + ciId + ' not found');
    const options = { direction, maxDepth, asOf, edgeTypes: [] };
    if (direction === 'downstream') {
      const walk = await this.graph.repo.impact(tenantId, ciId, options);
      const nodes = panelNodes(walk.nodes, null, (id) => (id === ciId ? 'down' : 'unaffected'));
      const services = await this.serviceFigures(tenantId, walk.services, 'unaffected');
      return { root, nodes, services, durationMs: Date.now() - started, deferred: false };
    }
    const scenario = panelScenario(tenantId, root, maxDepth, asOf);
    const [closure, walk] = await Promise.all([
      this.impactModel.closure(scenario),
      direction === 'upstream' ? null : this.graph.repo.impact(tenantId, ciId, options),
    ]);
    // Both ways, a service the walk reaches only downstream does not depend on the root.
    const offClosure = (listed: ReadonlySet<string>) => (walk === null ? [] : walk.services.filter((s) => !listed.has(s.ci.id)));
    if (!predictWide && closure.nodes.size > GRAPH.impactPanelInlineMaxNodes) {
      const nodes = panelNodes(walk?.nodes ?? [], closure.nodes, (id) => (id === ciId ? 'down' : closure.nodes.has(id) ? 'at_risk' : 'unaffected'));
      const reached = [...closure.nodes.values()].filter((n) => closure.serviceIds.has(n.ci.id));
      const services = await this.serviceFigures(tenantId, reached, 'at_risk');
      const spared = await this.serviceFigures(tenantId, offClosure(closure.serviceIds), 'unaffected');
      return { root, nodes, services: [...services, ...spared], durationMs: Date.now() - started, deferred: true };
    }
    const { simulation, predictedOf } = await this.impactModel.predictStates(scenario, closure);
    const nodes = panelNodes(walk?.nodes ?? [], closure.nodes, predictedOf);
    const services = await this.impactModel.serviceViews(tenantId, simulation);
    const spared = await this.serviceFigures(tenantId, offClosure(new Set(services.map((s) => s.service.id))), 'unaffected');
    return { root, nodes, services: [...services, ...spared], durationMs: Date.now() - started, deferred: false };
  }

  /** Reached services with their figures under a state the engine did not work out: unaffected, or at_risk until asked. */
  private async serviceFigures(tenantId: string, reached: readonly ImpactNode[], predicted: 'unaffected' | 'at_risk'): Promise<AffectedServiceView[]> {
    if (reached.length === 0) return [];
    const services = (await this.cis.byIds(tenantId, [...new Set(reached.map((s) => s.ci.id))])).filter((c) => c.type === 'business_service');
    const byId = new Map(services.map((c) => [c.id, c]));
    const facts = await this.facts.factsFor(tenantId, services, await this.facts.healthMap(tenantId, services.map((s) => s.id)));
    const out: AffectedServiceView[] = [];
    for (const node of reached) {
      const service = byId.get(node.ci.id);
      const f = facts.get(node.ci.id);
      if (!service || !f) continue;
      out.push({ service, tier: f.tier, predicted, path: node.path, usersAffected: predicted === 'unaffected' ? 0 : f.usersAffected, revenueAtRiskPerHour: f.revenuePerHour, slaBudgetRemainingMinutes: f.sla ? f.sla.remainingMinutes : null, recovery: f.recovery });
    }
    return out;
  }

  async path(tenantId: string, fromCiId: string, toCiId: string): Promise<RelationshipRecord[]> {
    const rels = await this.graph.repo.shortestPath(tenantId, fromCiId, toCiId, null);
    if (rels.length === 0) return [];
    const stored = new Map((await this.ciRepo.relationshipsByIds(tenantId, rels.map((r) => r.id))).map((r) => [r.id, r]));
    return rels.map((r) => stored.get(r.id) ?? fromGraph(r));
  }

  async layers(tenantId: string, userId: string): Promise<LayerSummaryView[]> {
    const [counts, visible] = await Promise.all([this.graph.repo.layerCounts(tenantId, null), this.preferences.visibleLayers(tenantId, userId)]);
    const byLayer = new Map(counts.map((c) => [c.layer, c]));
    return CI_LAYERS.map((layer) => {
      const c = byLayer.get(layer);
      return { layer, count: c?.count ?? 0, healthy: c?.healthy ?? 0, degraded: c?.degraded ?? 0, down: c?.down ?? 0, visible: visible === null || visible.includes(layer) };
    });
  }

  async setLayerVisibility(tenantId: string, userId: string, layer: CiLayer, visible: boolean): Promise<LayerSummaryView[]> {
    await this.preferences.setVisible(tenantId, userId, layer, visible);
    return this.layers(tenantId, userId);
  }
}

function fromGraph(r: GraphRelationship): RelationshipRecord {
  return { id: r.id, tenantId: r.tenantId, type: r.type, fromCiId: r.fromCiId, toCiId: r.toCiId, attributes: {}, source: GRAPH_SOURCE, observedAt: r.validFrom, validFrom: r.validFrom, validTo: r.validTo };
}

export type { CiRecord };
