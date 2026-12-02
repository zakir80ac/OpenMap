// REQ-BSM-003 — impact modelling use cases: save scenarios and run them through the BSM engine's
// simulate() with service models, facts and live health loaded from the CMDB and the graph.
import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { dependencyEdges, scenarioClosure, simulateWithStates, type ConditionSeverity, type ScenarioClosure, type SimulationWithStates } from '@openmap/bsm-engine';
import { runbookMinutes, SCENARIO_KIND_SEVERITY } from '@openmap/contracts';
import type { ImpactScenario, ImpactSimulation } from '@openmap/contracts';
import { CI_REPOSITORY, type CiRepository } from '../ci/ci.repository.js';
import type { CiRecord } from '../ci/ci.types.js';
import { GraphService } from '../db/graph.service.js';
import type { AffectedServiceView } from '../graph/graph.types.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { BsmFactsService } from '../services/bsm-facts.service.js';
import { IMPACT_REPOSITORY, type ImpactRepository } from './impact.repository.js';
import type { ScenarioInput } from './impact.schemas.js';
import type { ImpactScenarioView, ImpactSimulationView } from './impact.types.js';

/** The state a scenario kind starts its components in, from the contract's kind table (ADR-019). */
export function severityFor(kind: ImpactScenario['kind']): ConditionSeverity {
  return SCENARIO_KIND_SEVERITY[kind];
}

export function toScenarioView(s: ImpactScenario): ImpactScenarioView {
  return { id: s.id, name: s.name, kind: s.kind, origin: s.origin, failedCiIds: s.failedCiIds, options: s.options, createdBy: s.createdBy, createdAt: s.createdAt };
}

@Injectable()
export class ImpactService {
  constructor(
    @Inject(IMPACT_REPOSITORY) private readonly repo: ImpactRepository,
    @Inject(CI_REPOSITORY) private readonly cis: CiRepository,
    private readonly graph: GraphService,
    private readonly facts: BsmFactsService,
    private readonly outbox: OutboxService,
  ) {}

  async scenarios(tenantId: string): Promise<ImpactScenarioView[]> {
    return (await this.repo.scenarios(tenantId)).map(toScenarioView);
  }

  async scenario(tenantId: string, id: string): Promise<ImpactScenarioView> {
    const s = await this.repo.scenario(tenantId, id);
    if (!s) throw new NotFoundException('scenario ' + id + ' not found');
    return toScenarioView(s);
  }

  async simulation(tenantId: string, id: string): Promise<ImpactSimulationView | null> {
    const sim = await this.repo.simulation(tenantId, id);
    return sim ? this.toView(tenantId, sim) : null;
  }

  saveScenario(tenantId: string, createdBy: string, input: ScenarioInput): Promise<ImpactScenarioView> {
    return this.outbox.transaction(tenantId, async ({ tx, emit }) => {
      const scenario = await this.repo.saveScenario(tx, tenantId, createdBy, input);
      await emit({ type: 'openmap.audit.action', subject: scenario.id, data: { action: 'impact.scenario.saved', scenarioId: scenario.id, kind: scenario.kind, failedCiIds: scenario.failedCiIds, by: createdBy } });
      return toScenarioView(scenario);
    });
  }

  /**
   * What the scenario does, computed and not saved (ADR-082): the What-if run saves it; the assistant's "what happens if
   * X fails" asks the same engine about an unsaved scenario, so both answer alike.
   */
  async predict(scenario: ImpactScenario): Promise<ImpactSimulation> {
    return (await this.predictWithReach(scenario)).simulation;
  }

  /** The prediction and how many components the scenario reaches (its closure). */
  async predictWithReach(scenario: ImpactScenario): Promise<{ simulation: ImpactSimulation; reached: number }> {
    const { simulation, closure } = await this.predictStates(scenario);
    return { simulation, reached: closure.nodes.size };
  }

  /**
   * The prediction, the closure it was computed over and every component's predicted state (ADR-083): the Dependencies
   * screen draws the closure with these states, so it shows what the What-if and the assistant predict.
   */
  async predictStates(scenario: ImpactScenario, walked?: ScenarioClosure): Promise<SimulationWithStates & { closure: ScenarioClosure }> {
    const tenantId = scenario.tenantId;
    const severity = severityFor(scenario.kind);
    // The closure is walked once: it says which services and components the simulation touches, and simulate reuses it.
    const closure = walked ?? (await this.closure(scenario));
    // The closure's dependencies are read while the services' facts load (REQ-PERF-002, ADR-083): on a wide closure the
    // read is the longest step.
    const edgeRead = severity === 'at_risk' ? Promise.resolve([]) : dependencyEdges(this.graph.repo, tenantId, closure.nodes, scenario.options.at);
    // Awaited below; a failure before then must not surface as an unhandled rejection.
    edgeRead.catch(() => undefined);
    const services = (await this.cis.findByIds(tenantId, [...closure.serviceIds])).filter((c) => c.type === 'business_service');
    const models = await this.facts.modelsFor(tenantId, services.map((s) => s.id));
    const memberIds = [...models.values()].flatMap((m) => m.groups.flatMap((g) => g.memberCiIds));
    // Live health of the services and their model members only (REQ-PERF-002, ADR-083): every closure component takes
    // the state the scenario gives it, so its live state would be read and thrown away (tens of thousands of ids on a
    // wide closure); the dependencies outside the closure are read through loadHealth.
    const health = await this.facts.healthMap(tenantId, [...new Set([...memberIds, ...services.map((s) => s.id)])]);
    const facts = await this.facts.factsFor(tenantId, services, health);
    // A scenario with a runbook recovers in the runbook's time (ADR-048); otherwise the slowest service recovery.
    const runbookEstimate = scenario.runbook === null ? null : runbookMinutes(scenario.runbook);
    const outageMinutes = runbookEstimate ?? Math.max(0, ...[...facts.values()].map((f) => f.recovery?.estimatedMinutes ?? 0));
    const loadHealth = (ids: readonly string[]) => this.facts.healthMap(tenantId, ids);
    const edges = await edgeRead;
    const result = await simulateWithStates(this.graph.repo, { scenario, severity, health, models, facts, outageMinutes, closure, loadHealth, edges });
    result.simulation.recommendations = recommendationsFor(result.simulation, models, scenario.runbook);
    return { ...result, closure };
  }

  async runSimulation(tenantId: string, actor: string, scenarioId: string): Promise<ImpactSimulationView> {
    const scenario = await this.repo.scenario(tenantId, scenarioId);
    if (!scenario) throw new NotFoundException('scenario ' + scenarioId + ' not found');
    const result = await this.predict(scenario);
    const saved = await this.outbox.transaction(tenantId, async ({ tx, emit }) => {
      const sim = await this.repo.saveSimulation(tx, result);
      await emit({
        type: 'openmap.impact.simulation.completed',
        subject: sim.scenarioId,
        data: { simulationId: sim.id, scenarioId: sim.scenarioId, servicesDown: sim.totals.servicesDown, servicesDegraded: sim.totals.servicesDegraded, usersAffected: sim.totals.usersAffected, durationMs: sim.durationMs, by: actor },
      });
      return sim;
    });
    return this.toView(tenantId, saved);
  }

  /** What the scenario reaches: the upstream closure of its failed components, through a failed database's cluster. */
  closure(scenario: ImpactScenario): Promise<ScenarioClosure> {
    return scenarioClosure(this.graph.repo, scenario);
  }

  /** The simulation's services with their CIs, in the simulation's order (worst first). */
  async serviceViews(tenantId: string, sim: ImpactSimulation): Promise<AffectedServiceView[]> {
    const cis = new Map((await this.cis.findByIds(tenantId, sim.services.map((s) => s.serviceCiId))).map((c) => [c.id, c]));
    const services: AffectedServiceView[] = [];
    for (const s of sim.services) {
      const service = cis.get(s.serviceCiId);
      if (!service) continue;
      services.push({ service, tier: s.tier, predicted: s.predicted, path: s.path, usersAffected: s.usersAffected, revenueAtRiskPerHour: s.revenueAtRiskPerHour, slaBudgetRemainingMinutes: s.slaBudgetRemainingMinutes, recovery: s.recovery });
    }
    return services;
  }

  private async toView(tenantId: string, sim: ImpactSimulation): Promise<ImpactSimulationView> {
    const services = await this.serviceViews(tenantId, sim);
    return {
      id: sim.id,
      scenarioId: sim.scenarioId,
      ranAt: sim.ranAt,
      durationMs: sim.durationMs,
      failedCiIds: sim.failedCiIds,
      affectedApplicationCiIds: sim.affectedApplicationCiIds,
      services,
      totals: sim.totals,
      recommendations: sim.recommendations,
    };
  }

  /** The saved scenario as the engine sees it (with its runbook), or null. */
  scenarioRecord(tenantId: string, id: string): Promise<ImpactScenario | null> {
    return this.repo.scenario(tenantId, id);
  }

  cisByIds(tenantId: string, ids: readonly string[]): Promise<CiRecord[]> {
    return this.cis.findByIds(tenantId, ids);
  }
}

/**
 * The attached runbook first, then recovery steps for services predicted down or degraded, and a redundancy
 * recommendation for each such service none of whose groups has a member to spare (every part a single point of
 * failure). Each carries its kind and subject so the console words it in the reader's language (ADR-082).
 */
export function recommendationsFor(
  sim: ImpactSimulation,
  models: ReadonlyMap<string, { groups: ReadonlyArray<{ memberCiIds: readonly string[]; minHealthy: number }> }>,
  runbook: ImpactScenario['runbook'] = null,
): ImpactSimulation['recommendations'] {
  const out: ImpactSimulation['recommendations'] = [];
  // The attached procedure leads (ADR-048): its steps in order, its estimate the sum of their minutes.
  if (runbook !== null) out.push({ title: 'Follow runbook ' + runbook.code + ': ' + runbook.title, rationale: runbook.steps.map((s) => String(s.order) + '. ' + s.instruction).join(' '), estimatedMinutes: runbookMinutes(runbook), kind: 'runbook', subject: runbook.code + ': ' + runbook.title });
  for (const s of sim.services) {
    if (s.predicted !== 'down' && s.predicted !== 'degraded') continue;
    if (s.recovery) out.push({ title: 'Recover ' + s.name, rationale: s.recovery.description, estimatedMinutes: s.recovery.estimatedMinutes, kind: 'recover', subject: s.name });
    const model = models.get(s.serviceCiId);
    const spare = model?.groups.some((g) => g.memberCiIds.length > g.minHealthy) ?? false;
    if (!spare) {
      out.push({ title: 'Declare redundancy for ' + s.name, rationale: 'None of this service\'s parts has a declared alternative, so each one it needs is a single point of failure.', estimatedMinutes: null, kind: 'redundancy', subject: s.name });
    }
  }
  return out;
}
