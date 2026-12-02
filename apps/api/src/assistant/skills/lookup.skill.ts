// REQ-AI-007 (ADR-084) — `cmdb.lookup`: "show me X", "what is X". The name is resolved like any other (EntityResolver:
// exact name, display name or code; several or none are asked back) and the answer is the CI's record as the CMDB holds
// it: type, code, layer, lifecycle stage, live health from the graph, the attributes of the assistant's attribute
// families it carries, and how many relationships it holds. No model writes a query for it.
// - A question that named a type ("show me hosts in X") about a CI of another type lists CIs related to X, which only
//   the graph query can answer: that step runs instead, as before.
import { Injectable } from '@nestjs/common';
import { ASSISTANT } from '@openmap/constants';
import {
  ATTRIBUTE_FAMILIES,
  ATTRIBUTE_FAMILY_IDS,
  type AttributeFamilyId,
  type LlmClient,
  type SkillParams,
  type SkillResult,
  type Summary,
} from '@openmap/assistant';
import { HEALTH_STATES, type HealthState } from '@openmap/contracts';
import { Prisma } from '@openmap/db';
import type { CiRecord } from '../../ci/ci.types.js';
import { GraphService } from '../../db/graph.service.js';
import { PrismaService } from '../../db/prisma.service.js';
import { EntityResolver } from '../entity.resolver.js';
import { GraphSkill } from './graph.skill.js';
import { failure, resolveNames, result, startTimer, type SkillContext, type SkillOutcome } from './skill.js';

type LookupParams = Extract<SkillParams, { skill: 'cmdb.lookup' }>;
type RecordSummary = Extract<Summary, { kind: 'record' }>;

const HEALTH_QUERY =
  'UNWIND $ids AS id MATCH (c:Ci {id: id, tenantId: $tenantId}) RETURN c.id AS id, c.health AS health';

function asHealth(value: unknown): HealthState {
  return typeof value === 'string' && (HEALTH_STATES as readonly string[]).includes(value)
    ? (value as HealthState)
    : 'unknown';
}

/** A scalar attribute as text; objects and lists are not shown in a sentence. */
function shown(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() === '' ? null : value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
}

/** The attribute families the CI carries, in the families' order, one value each (the first key present). */
export function recordAttributes(ci: CiRecord): Array<{ family: AttributeFamilyId; value: string }> {
  const out: Array<{ family: AttributeFamilyId; value: string }> = [];
  const seen = new Set<string>();
  for (const family of ATTRIBUTE_FAMILY_IDS) {
    for (const key of ATTRIBUTE_FAMILIES[family].keys) {
      const value = shown(ci.attributes[key]);
      if (value === null || seen.has(key)) continue;
      seen.add(key);
      out.push({ family, value });
      break;
    }
    if (out.length >= ASSISTANT.lookupAttributes) break;
  }
  return out;
}

@Injectable()
export class LookupSkill {
  constructor(
    private readonly prisma: PrismaService,
    private readonly graph: GraphService,
    private readonly resolver: EntityResolver,
    private readonly graphSkill: GraphSkill,
  ) {}

  async run(step: LookupParams, context: SkillContext, llm: LlmClient): Promise<SkillOutcome> {
    const elapsed = startTimer();
    const named = await resolveNames(this.resolver, context, step.names, step.type === null ? [] : [step.type]);
    if (named.cis === null) return { results: [], clarification: named.clarification };
    // "Hosts in X" with X a rack: a list of other CIs, which is the graph query's to answer.
    if (step.type !== null && named.cis.every((ci) => ci.type !== step.type))
      return this.graphSkill.query({ skill: 'graph.query', question: context.question }, context, llm);
    const ids = named.cis.map((c) => c.id);
    const params = { tenantId: context.tenantId, ids };
    const countSql = Prisma.sql`
      SELECT c.id::text AS id, count(r.id)::int AS n
      FROM unnest(${ids}::uuid[]) AS c(id)
      LEFT JOIN relationships r ON r."tenantId" = ${context.tenantId}::uuid AND r."validTo" IS NULL
        AND (r."fromCiId" = c.id OR r."toCiId" = c.id)
      GROUP BY c.id`;
    try {
      const [healthRows, countRows] = await Promise.all([
        this.graph.repo.readOnly<{ id: string; health: unknown }>(HEALTH_QUERY, params),
        this.prisma.client.$queryRaw<Array<{ id: string; n: number }>>(countSql),
      ]);
      const health = new Map(healthRows.map((r) => [r.id, asHealth(r.health)]));
      const counts = new Map(countRows.map((r) => [r.id, r.n]));
      const results: SkillResult[] = named.cis.map((ci) => {
        const summary: RecordSummary = {
          kind: 'record',
          ciId: ci.id,
          name: ci.displayName,
          code: ci.code,
          type: ci.type,
          layer: ci.layer,
          lifecycle: ci.lifecycle,
          health: health.get(ci.id) ?? 'unknown',
          attributes: recordAttributes(ci),
          relationships: counts.get(ci.id) ?? 0,
          observedAt: ci.observedAt,
        };
        const row: Record<string, unknown> = {
          id: ci.id,
          name: ci.displayName,
          code: ci.code,
          type: ci.type,
          layer: ci.layer,
          lifecycle: ci.lifecycle,
          health: summary.health,
          relationships: summary.relationships,
          ...Object.fromEntries(summary.attributes.map((a) => [a.family, a.value])),
        };
        return result(step, 'postgres', countSql.sql + '\n' + HEALTH_QUERY, { ...params, names: step.names }, [row], elapsed(), summary, [ci.id]);
      });
      return { results, clarification: null };
    } catch (err) {
      return failure(step, 'postgres', 'cmdb.lookup', params, elapsed(), err);
    }
  }
}
