// REQ-AI-001 REQ-AI-007 (ADR-028) — the graph-side skills: `impact` through the dependency graph's impact closure
// with predicted states, `history` from the bitemporal CI versions, and `graph.query`, the validated NL→Cypher path
// of REQ-AI-001 kept as the fallback for open-ended lookups. A name that is ambiguous or unknown is a
// clarification; an unanswerable question is a refusal with its reason, never a guess.
import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { ASSISTANT, GRAPH } from '@openmap/constants';
import type { ImpactScenario } from '@openmap/contracts';
import {
  ask,
  AssistantError,
  type ImpactLine,
  type LlmClient,
  type SkillParams,
  type Summary,
} from '@openmap/assistant';
import { CI_REPOSITORY, type CiRepository } from '../../ci/ci.repository.js';
import type { CiRecord } from '../../ci/ci.types.js';
import { isUuid } from '../../common/uuid.js';
import { GraphService } from '../../db/graph.service.js';
import { GraphQueryService } from '../../graph/graph.service.js';
import { dependencyEdgesQueries } from '@openmap/graph';
import { ImpactService } from '../../impact/impact.service.js';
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

type ImpactParams = Extract<SkillParams, { skill: 'impact' }>;
type HistoryParams = Extract<SkillParams, { skill: 'history' }>;
type GraphParams = Extract<SkillParams, { skill: 'graph.query' }>;

/** UUIDs appearing anywhere in the result rows; they are resolved to CIs for the console to link. */
export function ciIdsIn(rows: ReadonlyArray<Record<string, unknown>>): string[] {
  const ids = new Set<string>();
  const visit = (v: unknown): void => {
    if (isUuid(v)) ids.add(v);
    else if (Array.isArray(v)) v.forEach(visit);
    else if (v !== null && typeof v === 'object') Object.values(v as Record<string, unknown>).forEach(visit);
  };
  rows.forEach(visit);
  return [...ids];
}

/** Attribute keys whose value differs between two versions of a CI. */
type ImpactSummary = Extract<Summary, { kind: 'impact' }>;

const SERVICE_TYPE = 'business_service';
/** dependencyEdgesQueries returns impact edges, then a service's parts, then a group's members. */
const SERVICE_PARTS_QUERY = 1;

function queryArgs(q: { text: string; params: Record<string, unknown> } | undefined): [string, Record<string, unknown>] {
  if (q === undefined) throw new Error('no service parts query');
  return [q.text, q.params];
}

export function changedKeys(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k])).sort();
}

@Injectable()
export class GraphSkill {
  constructor(
    private readonly impactService: GraphQueryService,
    private readonly impactModel: ImpactService,
    private readonly graph: GraphService,
    private readonly resolver: EntityResolver,
    @Inject(CI_REPOSITORY) private readonly cis: CiRepository,
  ) {}

  private async one(
    step: { names: string[] },
    context: SkillContext,
  ): Promise<{ ci: CiRecord | null; clarification: SkillOutcome['clarification'] }> {
    const name = step.names[0];
    if (name === undefined)
      return { ci: null, clarification: { key: 'assistant.clarify.needName', params: {}, options: [] } };
    // "the host named X" narrows an ambiguous name to the types the question used before the person is asked.
    let resolution = await this.resolver.resolve(context.tenantId, name);
    if (resolution.exact.length > 1 && context.types.length > 0) {
      const narrowed = await this.resolver.resolve(context.tenantId, name, context.types);
      if (narrowed.exact.length > 0) resolution = narrowed;
    }
    const ci = settled(resolution);
    return ci === null
      ? { ci: null, clarification: nameClarification(resolution, context.question) }
      : { ci, clarification: null };
  }

  async impact(step: ImpactParams, context: SkillContext): Promise<SkillOutcome> {
    const elapsed = startTimer();
    const target = await this.one(step, context);
    if (target.ci === null) return { results: [], clarification: target.clarification };
    const query =
      'impact(ciId=' +
      target.ci.id +
      ', direction=' +
      step.direction +
      ', maxDepth=' +
      String(GRAPH.defaultImpactDepth) +
      ')';
    const params = { ci: target.ci.displayName, direction: step.direction };
    try {
      const summary = step.direction === 'upstream' ? await this.upstream(target.ci, context) : await this.downstream(target.ci, context);
      const services = summary.services;
      const rows = services.map((s) => ({ service: s.name, predicted: s.predicted }));
      return {
        results: [
          result(step, 'memgraph', query, params, rows, elapsed(), summary, [
            target.ci.id,
            ...services.map((s) => s.ciId),
          ]),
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

  /**
   * ADR-082 — "what happens if X fails" is asked of the What-if engine, on a scenario it computes and does not save, so
   * the assistant and the What-if screen predict alike (redundancy honoured, a cluster's other node holding).
   */
  private async upstream(ci: CiRecord, context: SkillContext): Promise<ImpactSummary> {
    const scenario: ImpactScenario = {
      id: randomUUID(),
      tenantId: context.tenantId,
      name: ci.displayName,
      kind: ASSISTANT.impactCondition,
      origin: ASSISTANT.impactOrigin,
      failedCiIds: [ci.id],
      options: { maxDepth: GRAPH.defaultImpactDepth, honourRedundancy: true, includeSharedServices: true, at: null },
      createdBy: ASSISTANT.impactActor,
      createdAt: new Date().toISOString(),
      changeRef: null,
      runbook: null,
    };
    const { simulation, reached } = await this.impactModel.predictWithReach(scenario);
    const services: ImpactLine[] = simulation.services
      .filter((s) => s.predicted !== 'unaffected')
      .map((s) => ({ ciId: s.serviceCiId, name: s.name, predicted: s.predicted }));
    return {
      kind: 'impact',
      root: { ciId: ci.id, name: ci.displayName },
      direction: 'upstream',
      services,
      down: simulation.totals.servicesDown,
      degraded: simulation.totals.servicesDegraded,
      nodes: reached,
      dependencies: [],
      rootType: ci.type,
    };
  }

  /** What X depends on: its direct dependencies, nearest first, and the business services along the chain. */
  private async downstream(ci: CiRecord, context: SkillContext): Promise<ImpactSummary> {
    const view = await this.impactService.impact(context.tenantId, ci.id, 'downstream', GRAPH.defaultImpactDepth, null);
    // A business service depends on its parts, whose part_of_service edges point at it: the downstream walk does not
    // see them, so they are read as the service's dependencies (the same edges a what-if reads).
    const parts =
      ci.type === SERVICE_TYPE
        ? (
            await this.graph.repo.readOnly<{ to: string }>(
              ...queryArgs(dependencyEdgesQueries(context.tenantId, [ci.id], null)[SERVICE_PARTS_QUERY]),
            )
          ).map((r) => r.to)
        : [];
    const direct = parts.length > 0 ? parts : view.nodes.filter((n) => n.depth === 1).map((n) => n.ciId);
    const records = await this.cis.findByIds(context.tenantId, direct.slice(0, ASSISTANT.skillRowLimit));
    return {
      kind: 'impact',
      root: { ciId: ci.id, name: ci.displayName },
      direction: 'downstream',
      services: view.services.map((s) => ({ ciId: s.service.id, name: s.service.displayName, predicted: s.predicted })),
      down: 0,
      degraded: 0,
      nodes: view.nodes.length,
      dependencies: records.map((r) => ({ name: r.displayName, type: r.type })),
      rootType: ci.type,
    };
  }

  async history(step: HistoryParams, context: SkillContext): Promise<SkillOutcome> {
    const elapsed = startTimer();
    const target = await this.one(step, context);
    if (target.ci === null) return { results: [], clarification: target.clarification };
    const query = 'versions(ciId=' + target.ci.id + ')';
    const params = { ci: target.ci.displayName };
    try {
      const versions = [...(await this.cis.versions(context.tenantId, target.ci.id, null, null))].sort(
        (a, b) => a.validFrom.localeCompare(b.validFrom),
      );
      const latest = versions.at(-1);
      const previous = versions.slice(0, -1).at(-1);
      const summary: Summary = {
        kind: 'history',
        ci: { ciId: target.ci.id, name: target.ci.displayName },
        versions: versions.length,
        latestAt: latest?.validFrom ?? null,
        changedKeys:
          latest !== undefined && previous !== undefined
            ? changedKeys(previous.attributes, latest.attributes)
            : [],
      };
      const rows = versions.map((v) => ({
        validFrom: v.validFrom,
        validTo: v.validTo,
        observedAt: v.observedAt,
        checksum: v.checksum,
      }));
      return {
        results: [result(step, 'postgres', query, params, rows, elapsed(), summary, [target.ci.id])],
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

  async query(step: GraphParams, context: SkillContext, llm: LlmClient): Promise<SkillOutcome> {
    const elapsed = startTimer();
    try {
      const answer = await ask(step.question, context.tenantId, llm, this.graph.repo);
      const summary: Summary = { kind: 'graph', rows: answer.rows, truncated: answer.truncated };
      return {
        results: [
          result(
            step,
            'memgraph',
            answer.cypher,
            { tenantId: context.tenantId },
            answer.rows,
            elapsed(),
            summary,
            ciIdsIn(answer.rows),
          ),
        ],
        clarification: null,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const cypher = err instanceof AssistantError ? (err.cypher ?? '') : '';
      return {
        results: [failed(step, 'memgraph', cypher, { tenantId: context.tenantId }, elapsed(), message)],
        clarification: null,
      };
    }
  }
}
