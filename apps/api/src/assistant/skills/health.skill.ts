// REQ-AI-007 (ADR-082) — `health`: the live health of CIs, read from the graph where the Services screen reads it.
// - Named CIs ("Is SWIFT Payments healthy?") answer with their own state; a name that matches nothing, or several CIs,
//   is asked back like any other.
// - A type and a state ("Which business services are down?") list the type's current CIs in that state.
// - A type alone ("How healthy are the business services?") counts them by state.
// A CI nobody monitors has no health property and reads as unknown, never as healthy.
import { Injectable } from '@nestjs/common';
import { ASSISTANT } from '@openmap/constants';
import type { SkillParams, Summary } from '@openmap/assistant';
import { HEALTH_STATES, type HealthState } from '@openmap/contracts';
import { typeLabel } from '@openmap/graph';
import { GraphService } from '../../db/graph.service.js';
import { EntityResolver } from '../entity.resolver.js';
import {
  failed,
  nameClarification,
  result,
  settled,
  startTimer,
  type SkillContext,
  type SkillOutcome,
} from './skill.js';

type HealthParams = Extract<SkillParams, { skill: 'health' }>;
type HealthSummary = Extract<Summary, { kind: 'health' }>;

/** The subject when the question names a state but no type: "what is down?" is about the business services. */
const DEFAULT_TYPE = 'business_service';

function asHealth(value: unknown): HealthState {
  return typeof value === 'string' && (HEALTH_STATES as readonly string[]).includes(value)
    ? (value as HealthState)
    : 'unknown';
}

@Injectable()
export class HealthSkill {
  constructor(
    private readonly graph: GraphService,
    private readonly resolver: EntityResolver,
  ) {}

  async run(step: HealthParams, context: SkillContext): Promise<SkillOutcome> {
    const elapsed = startTimer();
    if (step.names.length > 0) return this.named(step, context, elapsed);
    const type = step.type ?? DEFAULT_TYPE;
    const label = typeLabel(type);
    const params: Record<string, unknown> = { tenantId: context.tenantId, state: step.health };
    // Inline: a bound number reaches Memgraph as a float, which LIMIT refuses.
    const limit = String(Math.trunc(Math.min(step.topN, ASSISTANT.skillRowLimit)));
    const counts =
      'MATCH (c:' +
      label +
      " {tenantId: $tenantId}) WHERE c.validTo IS NULL RETURN coalesce(c.health, 'unknown') AS health, count(*) AS n";
    const listed =
      'MATCH (c:' +
      label +
      " {tenantId: $tenantId}) WHERE c.validTo IS NULL AND coalesce(c.health, 'unknown') = $state " +
      'RETURN c.id AS id, coalesce(c.displayName, c.name) AS name ORDER BY name LIMIT ' +
      limit;
    try {
      const byState = await this.graph.repo.readOnly<{ health: unknown; n: number }>(counts, params);
      const countOf = new Map<HealthState, number>();
      for (const r of byState)
        countOf.set(asHealth(r.health), (countOf.get(asHealth(r.health)) ?? 0) + r.n);
      const all = [...countOf.values()].reduce((a, n) => a + n, 0);
      const lines =
        step.health === null
          ? []
          : (await this.graph.repo.readOnly<{ id: string; name: string }>(listed, params)).map((r) => ({
              ciId: r.id,
              name: r.name,
              health: step.health ?? 'unknown',
            }));
      const summary: HealthSummary = {
        kind: 'health',
        type,
        state: step.health,
        lines,
        total: step.health === null ? all : (countOf.get(step.health) ?? 0),
        counts:
          step.health === null
            ? HEALTH_STATES.map((h) => ({ health: h, count: countOf.get(h) ?? 0 })).filter((c) => c.count > 0)
            : [],
      };
      const rows =
        step.health === null
          ? summary.counts.map((c) => ({ health: c.health, count: c.count }))
          : lines.map((l) => ({ name: l.name, health: l.health }));
      return {
        results: [
          result(
            step,
            'memgraph',
            step.health === null ? counts : listed,
            params,
            rows,
            elapsed(),
            summary,
            lines.map((l) => l.ciId),
          ),
        ],
        clarification: null,
      };
    } catch (err) {
      return {
        results: [
          failed(
            step,
            'memgraph',
            counts,
            params,
            elapsed(),
            err instanceof Error ? err.message : String(err),
          ),
        ],
        clarification: null,
      };
    }
  }

  private async named(
    step: HealthParams,
    context: SkillContext,
    elapsed: () => number,
  ): Promise<SkillOutcome> {
    // Like any named skill: a name is resolved across every type, narrowed to the question's types only when ambiguous.
    const resolutions = await Promise.all(
      step.names.map(async (name) => {
        const all = await this.resolver.resolve(context.tenantId, name);
        if (all.exact.length <= 1 || context.types.length === 0) return all;
        const narrowed = await this.resolver.resolve(context.tenantId, name, context.types);
        return narrowed.exact.length > 0 ? narrowed : all;
      }),
    );
    const unsettled = resolutions.find((r) => settled(r) === null);
    if (unsettled !== undefined)
      return { results: [], clarification: nameClarification(unsettled, context.question) };
    const cis = resolutions.map((r) => settled(r)).filter((c) => c !== null);
    const query =
      'UNWIND $ids AS id MATCH (c:Ci {id: id, tenantId: $tenantId}) RETURN c.id AS id, c.health AS health';
    const params = { tenantId: context.tenantId, ids: cis.map((c) => c.id) };
    try {
      const health = new Map(
        (await this.graph.repo.readOnly<{ id: string; health: unknown }>(query, params)).map((r) => [
          r.id,
          asHealth(r.health),
        ]),
      );
      const lines = cis.map((c) => ({
        ciId: c.id,
        name: c.displayName,
        health: health.get(c.id) ?? 'unknown',
      }));
      const summary: HealthSummary = {
        kind: 'health',
        type: cis[0]?.type ?? null,
        state: null,
        lines,
        total: lines.length,
        counts: [],
      };
      return {
        results: [
          result(
            step,
            'memgraph',
            query,
            params,
            lines.map((l) => ({ name: l.name, health: l.health })),
            elapsed(),
            summary,
            lines.map((l) => l.ciId),
          ),
        ],
        clarification: null,
      };
    } catch (err) {
      return {
        results: [
          failed(
            step,
            'memgraph',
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
