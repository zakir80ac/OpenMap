// T-142 REQ-AI-007 (ADR-084) — skill rules behind the new answers, with the stores as stand-ins (the evaluation, T-143,
// runs the same paths on the real stack):
// - a rack's power is the sum of its PDUs' latest samples, and says how many of its PDUs report; racks rank by that sum;
// - a name two CIs share settles on the one the skill has something on (the host with the warranty), else is asked back;
// - a CI's record lists the attribute families it carries, one value each, scalars only.
import { describe, expect, it } from 'vitest';
import type { Summary } from '@openmap/assistant';
import type { CiRecord } from '../ci/ci.types.js';
import type { QueryParams } from '../db/clickhouse.service.js';
import type { NameResolution } from './entity.resolver.js';
import { recordAttributes } from './skills/lookup.skill.js';
import { MetricsSkill } from './skills/metrics.skill.js';
import { resolveNames, type SkillContext } from './skills/skill.js';

const RACK_A = '11111111-1111-4111-8111-111111111111';
const RACK_B = '22222222-2222-4222-8222-222222222222';
const PDUS = [
  '33333333-3333-4333-8333-333333333331',
  '33333333-3333-4333-8333-333333333332',
  '33333333-3333-4333-8333-333333333333',
  '33333333-3333-4333-8333-333333333334',
];

function ci(id: string, type: CiRecord['type'], name: string, attributes: Record<string, unknown> = {}): CiRecord {
  return {
    id,
    tenantId: 't',
    type,
    layer: 'dc',
    name,
    displayName: name,
    code: name.toUpperCase(),
    identity: {},
    attributes,
    tags: [],
    externalIds: [],
    lifecycle: 'discovered',
    userLabel: null,
    customFields: {},
    source: { collector: 'test', runId: 'r', confidence: 1 } as unknown as CiRecord['source'],
    observedAt: '2026-10-01T00:00:00.000Z',
    validFrom: '2026-10-01T00:00:00.000Z',
    validTo: null,
    checksum: '',
  };
}

const context: SkillContext = { tenantId: 't', locale: 'en', question: 'q', types: [] };

function powerSkill(resolution: NameResolution): { skill: MetricsSkill; sql: string[] } {
  const sql: string[] = [];
  // Rack A holds PDUs 1, 2 and 4 (4 does not report), rack B holds PDU 3.
  const pairs = [
    { container: RACK_A, pdu: PDUS[0] },
    { container: RACK_A, pdu: PDUS[1] },
    { container: RACK_A, pdu: PDUS[3] },
    { container: RACK_B, pdu: PDUS[2] },
  ];
  const prisma = {
    client: {
      $queryRaw: (query: { sql: string }) => {
        sql.push(query.sql);
        return Promise.resolve(query.sql.includes('WITH RECURSIVE') ? pairs : [{ id: RACK_A }, { id: RACK_B }]);
      },
    },
  };
  const clickhouse = {
    database: 'openmap',
    query: (_name: string, _sql: string, _params: QueryParams) =>
      Promise.resolve([
        { ci_id: PDUS[0], v: 1200, ts_ms: 1_000 },
        { ci_id: PDUS[1], v: 2210, ts_ms: 1_000 },
        { ci_id: PDUS[2], v: 2500, ts_ms: 2_000 },
      ]),
  };
  const cis = { findByIds: (_t: string, ids: string[]) => Promise.resolve(ids.map((id) => ci(id, 'rack', id === RACK_A ? 'RACK-A' : 'RACK-B'))) };
  const catalogue = { resolveFilters: () => Promise.resolve({ resolved: [], unresolved: [] }) };
  const resolver = { resolve: () => Promise.resolve(resolution) };
  const skill = new MetricsSkill(
    clickhouse as unknown as ConstructorParameters<typeof MetricsSkill>[0],
    prisma as unknown as ConstructorParameters<typeof MetricsSkill>[1],
    cis as unknown as ConstructorParameters<typeof MetricsSkill>[2],
    catalogue as unknown as ConstructorParameters<typeof MetricsSkill>[3],
    resolver as unknown as ConstructorParameters<typeof MetricsSkill>[4],
  );
  return { skill, sql };
}

const step = { skill: 'metrics.latest' as const, metric: 'dcim.power.watts' as const, type: 'rack' as const, aggregate: 'avg' as const, names: [], filters: [], topN: 5 };

describe('container power', () => {
  it("a named rack's power is its PDUs' sum, with how many of them report", async () => {
    const rack = ci(RACK_A, 'rack', 'RACK-A');
    const { skill, sql } = powerSkill({ name: 'rack-a', exact: [rack], close: [] });
    const outcome = await skill.run({ ...step, names: ['rack-a'] }, context);
    const summary = outcome.results[0]?.summary as Extract<Summary, { kind: 'power' }>;
    expect(summary).toMatchObject({ kind: 'power', ci: { name: 'RACK-A' }, value: 1200 + 2210, sampled: 2, pdus: 3, aggregate: 'sum' });
    // The facility tree is walked through located_in only, never through the hosts the rack holds.
    expect(sql.some((s) => s.includes('WITH RECURSIVE') && s.includes('located_in'))).toBe(true);
  });
  it('racks rank by their PDUs’ sums', async () => {
    const { skill } = powerSkill({ name: '', exact: [], close: [] });
    const outcome = await skill.run({ ...step, aggregate: 'max' }, context);
    const summary = outcome.results[0]?.summary as Extract<Summary, { kind: 'power' }>;
    expect(summary.ranked.map((r) => [r.name, r.value])).toEqual([
      ['RACK-A', 3410],
      ['RACK-B', 2500],
    ]);
    expect(summary.value).toBe(3410);
  });
});

describe('names two CIs share', () => {
  const host = ci(RACK_A, 'host', 'ahv-01');
  const hypervisor = ci(RACK_B, 'hypervisor', 'ahv-01');
  const resolver = { resolve: () => Promise.resolve({ name: 'ahv-01', exact: [host, hypervisor], close: [] }) };
  it('settle on the one the skill has something on', async () => {
    const named = await resolveNames(resolver, context, ['ahv-01'], [], (cis) => Promise.resolve(cis.filter((c) => c.type === 'host')));
    expect(named.cis?.map((c) => c.type)).toEqual(['host']);
  });
  it('are asked back when nothing tells them apart', async () => {
    const named = await resolveNames(resolver, context, ['ahv-01']);
    expect(named.cis).toBeNull();
    expect(named.clarification?.key).toBe('assistant.clarify.which');
    expect(named.clarification?.options).toHaveLength(2);
  });
});

describe("a CI's record", () => {
  it('lists the attribute families it carries, one value each, scalars only', () => {
    const host = ci(RACK_A, 'host', 'h', { memoryGb: 1024, cpuCores: 80, site: 'DMM', components: [{ kind: 'disk' }], osName: ' ' });
    expect(recordAttributes(host)).toEqual([
      { family: 'memory', value: '1024' },
      { family: 'cpu', value: '80' },
      { family: 'site', value: 'DMM' },
    ]);
  });
});
