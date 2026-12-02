// REQ-AI-004 (ADR-082) — the `impact.scenario` skill: a briefing on one saved what-if simulation, for the person on
// call. It reads the simulation (never runs one) and arranges what it predicts:
// - the failed components that reach an affected service, the one reaching the most critical services first (most
//   services down, then the best tier among them, then most services degraded), each with the services it reaches;
// - the shared causes: components between the failed ones and the services that two or more affected services fail
//   through, the one nearest the services kept when several carry exactly the same services, and none whose services
//   all fail through a larger one already named;
// - the runbook attached to the scenario, and how many reached services the model spares.
import { Injectable } from '@nestjs/common';
import { ASSISTANT, BSM } from '@openmap/constants';
import { runbookMinutes, SCENARIO_KIND_SEVERITY, type ImpactScenario } from '@openmap/contracts';
import type { PlanStep, ScenarioRoot, ScenarioShared, Summary } from '@openmap/assistant';
import type { AffectedServiceView } from '../../graph/graph.types.js';
import { ImpactService } from '../../impact/impact.service.js';
import type { ImpactSimulationView } from '../../impact/impact.types.js';
import { failed, result, startTimer, type SkillContext, type SkillOutcome } from './skill.js';

type ScenarioParams = Extract<PlanStep, { skill: 'impact.scenario' }>;
type ScenarioSummary = Extract<Summary, { kind: 'scenario' }>;

/** Worst prediction first (BSM.predictedOrder), then the most critical tier. */
function worstFirst(a: AffectedServiceView, b: AffectedServiceView): number {
  return BSM.predictedOrder.indexOf(a.predicted) - BSM.predictedOrder.indexOf(b.predicted) || a.tier - b.tier;
}

/** The order roots are restored in: most services down, then the most critical tier among them, then most degraded. */
function rootOrder(a: AffectedServiceView[], b: AffectedServiceView[]): number {
  const down = (xs: AffectedServiceView[]) => xs.filter((s) => s.predicted === 'down');
  const bestTier = (xs: AffectedServiceView[]) => Math.min(...xs.map((s) => s.tier));
  return down(b).length - down(a).length || bestTier(a) - bestTier(b) || b.length - a.length;
}

/**
 * Arranges a simulation for the briefing. `names` maps every CI id on the services' paths to its display name; the
 * services carry their own.
 */
export function arrangeScenario(
  scenario: Pick<ImpactScenario, 'kind' | 'runbook' | 'failedCiIds'>,
  sim: Pick<ImpactSimulationView, 'services' | 'totals'>,
  names: ReadonlyMap<string, string>,
): ScenarioSummary {
  const affected = sim.services.filter((s) => s.predicted !== 'unaffected');
  const byRoot = new Map<string, AffectedServiceView[]>();
  for (const s of affected) {
    const root = s.path[0];
    if (root === undefined) continue;
    byRoot.set(root, [...(byRoot.get(root) ?? []), s]);
  }
  const roots: ScenarioRoot[] = [...byRoot.entries()]
    .sort(([, a], [, b]) => rootOrder(a, b))
    .map(([ciId, services]) => ({
      ciId,
      name: names.get(ciId) ?? ciId,
      services: [...services]
        .sort(worstFirst)
        .map((s) => ({ name: s.service.displayName, predicted: s.predicted, tier: s.tier })),
    }));

  // Components several affected services fail through, other than the failed ones and the services themselves.
  const failedIds = new Set(scenario.failedCiIds);
  const through = new Map<string, { services: Set<string>; nearness: number }>();
  for (const s of affected) {
    s.path.forEach((id, index) => {
      if (failedIds.has(id) || id === s.service.id) return;
      const entry = through.get(id) ?? { services: new Set<string>(), nearness: 0 };
      entry.services.add(s.service.displayName);
      entry.nearness = Math.max(entry.nearness, index);
      through.set(id, entry);
    });
  }
  const bySet = new Map<string, { ciId: string; services: string[]; nearness: number }>();
  for (const [ciId, entry] of through) {
    if (entry.services.size < ASSISTANT.sharedCauseMinServices) continue;
    const services = [...entry.services].sort();
    const key = services.join('\u0000');
    const kept = bySet.get(key);
    if (kept === undefined || entry.nearness > kept.nearness)
      bySet.set(key, { ciId, services, nearness: entry.nearness });
  }
  // Largest first; a cause whose services all fail through a larger one already named adds nothing (an application
  // behind the monitoring service every component depends on).
  const kept: Array<{ ciId: string; services: string[] }> = [];
  for (const s of [...bySet.values()].sort((a, b) => b.services.length - a.services.length || b.nearness - a.nearness)) {
    if (kept.some((k) => s.services.every((x) => k.services.includes(x)))) continue;
    kept.push(s);
  }
  const shared: ScenarioShared[] = kept
    .slice(0, ASSISTANT.summaryNames)
    .map((s) => ({ ciId: s.ciId, name: names.get(s.ciId) ?? s.ciId, services: s.services }));

  const runbook = scenario.runbook;
  return {
    kind: 'scenario',
    condition: scenario.kind,
    atRisk: SCENARIO_KIND_SEVERITY[scenario.kind] === 'at_risk',
    components: scenario.failedCiIds.map((id) => names.get(id) ?? id),
    roots,
    shared,
    down: sim.totals.servicesDown,
    degraded: sim.totals.servicesDegraded,
    exposed: affected.filter((s) => s.predicted === 'at_risk').length,
    spared: sim.services.length - affected.length,
    runbook:
      runbook === null
        ? null
        : {
            code: runbook.code,
            title: runbook.title,
            steps: runbook.steps.length,
            minutes: runbookMinutes(runbook),
          },
  };
}

@Injectable()
export class ScenarioSkill {
  constructor(private readonly impact: ImpactService) {}

  async run(step: ScenarioParams, context: SkillContext): Promise<SkillOutcome> {
    const elapsed = startTimer();
    const query = 'impactSimulation(id=' + step.simulationId + ')';
    const params = { simulationId: step.simulationId };
    try {
      const sim = await this.impact.simulation(context.tenantId, step.simulationId);
      const scenario =
        sim === null ? null : await this.impact.scenarioRecord(context.tenantId, sim.scenarioId);
      if (sim === null || scenario === null)
        return {
          results: [
            failed(
              step,
              'postgres',
              query,
              params,
              elapsed(),
              'simulation ' + step.simulationId + ' not found',
            ),
          ],
          clarification: null,
        };
      const pathIds = [...new Set([...scenario.failedCiIds, ...sim.services.flatMap((s) => s.path)])];
      const cis = await this.impact.cisByIds(context.tenantId, pathIds);
      const names = new Map(cis.map((c) => [c.id, c.displayName]));
      for (const s of sim.services) names.set(s.service.id, s.service.displayName);
      const summary = arrangeScenario(scenario, sim, names);
      const rows = sim.services
        .filter((s) => s.predicted !== 'unaffected')
        .map((s) => ({
          service: s.service.displayName,
          predicted: s.predicted,
          tier: s.tier,
          rootCause: names.get(s.path[0] ?? '') ?? '',
        }));
      const grounding = [
        ...scenario.failedCiIds,
        ...summary.shared.map((s) => s.ciId),
        ...sim.services.filter((s) => s.predicted !== 'unaffected').map((s) => s.service.id),
      ];
      return {
        results: [result(step, 'postgres', query, params, rows, elapsed(), summary, [...new Set(grounding)])],
        clarification: null,
      };
    } catch (err) {
      return {
        results: [
          failed(
            step,
            'postgres',
            query,
            params,
            elapsed(),
            err instanceof Error ? err.message : String(err),
          ),
        ],
        clarification: null,
      };
    }
  }
}
