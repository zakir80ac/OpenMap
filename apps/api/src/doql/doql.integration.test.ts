// T-669 REQ-UI-022 (ADR-079) — DOQL against the compose ClickHouse and Postgres, with two tenants of its own:
// - provisioning gives each tenant a database whose views have exactly the contract's columns and types;
// - a tenant's query sees its own CIs only; the analytics tables, the other tenant's database, writes, DDL and raising
//   its own limits are refused by ClickHouse and answered as a bad request with ClickHouse's message;
// - a result longer than DOQL.maxRows is cut and flagged; trailing semicolons are dropped;
// - saved queries: created, found by name, renamed, a duplicate name refused, deleted; saving and deleting are audited.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { BadRequestException } from '@nestjs/common';
import { DOQL } from '@openmap/constants';
import { DOQL_VIEW_NAMES, DOQL_VIEWS, doqlIdentifier } from '@openmap/contracts';
import { createPrismaClient } from '@openmap/db';
import { loadEnv } from '@openmap/config';
import { retryOnDeadlock } from '../__tests__/deadlock.js';

process.env['REPORTS_SCHEDULE_INTERVAL_MS'] = '0';
process.env['IMPACT_VALIDATION_INTERVAL_MS'] = '0';
process.env['ANOMALY_INTERVAL_MS'] = '0';
const { AppModule } = await import('../app.module.js');
const { DoqlService } = await import('./doql.service.js');
const { ClickHouseService, clickhouseTime } = await import('../db/clickhouse.service.js');

const env = loadEnv();
const prisma = createPrismaClient(env);
const TIMEOUT_MS = 120_000;
const organizationId = randomUUID();
const tenantA = randomUUID();
const tenantB = randomUUID();
const ACTOR = 'doql-itest';
/** CIs × this many repeats is more than DOQL.maxRows for tenant A's two CIs. */
const REPEAT = Math.ceil(DOQL.maxRows / 2) + 1;
let app: NestFastifyApplication;

function ciRow(tenantId: string, name: string): Record<string, unknown> {
  const now = clickhouseTime(new Date());
  return {
    tenant_id: tenantId, ci_id: randomUUID(), type: 'host', layer: 'hardware', lifecycle: 'discovered', name, display_name: name, identity_key: 'doql:' + name,
    identity: '{}', attributes: JSON.stringify({ os: 'linux' }), tags: ['doql'], user_label: '', source_collector_id: 'itest', source_node_id: 'itest',
    source_run_id: randomUUID(), source_confidence: 1, observed_at: now, valid_from: now, valid_to: null, checksum: 'c'.repeat(64),
  };
}

async function rejected(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(BadRequestException);
    return (error as Error).message;
  }
  throw new Error('expected the query to be refused');
}

describe('DOQL (integration)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), { logger: ['error', 'warn'] });
    await app.init();
    await prisma.organization.create({ data: { id: organizationId, name: 'DOQL org', industry: 'test', timeZone: 'UTC', defaultLocale: 'en', regulatoryScope: [], airGapped: true } });
    await prisma.tenant.create({ data: { id: tenantA, organizationId, name: 'DOQL A', slug: 'doql-a-' + tenantA.slice(0, 8) } });
    await prisma.tenant.create({ data: { id: tenantB, organizationId, name: 'DOQL B', slug: 'doql-b-' + tenantB.slice(0, 8) } });
    await app.get(ClickHouseService).insert('ci_history', [ciRow(tenantA, 'a-srv-1'), ciRow(tenantA, 'a-srv-2'), ciRow(tenantB, 'b-srv-1')]);
  }, TIMEOUT_MS);

  afterAll(async () => {
    const ch = app.get(ClickHouseService);
    for (const t of [tenantA, tenantB]) {
      await ch.command('doql.itest.cleanup', 'DROP USER IF EXISTS ' + doqlIdentifier(t));
      await ch.command('doql.itest.cleanup', 'DROP DATABASE IF EXISTS ' + doqlIdentifier(t));
    }
    await ch.command('doql.itest.cleanup', "DELETE FROM " + ch.database + ".ci_history WHERE tenant_id IN ('" + tenantA + "', '" + tenantB + "')");
    await retryOnDeadlock(() => prisma.outboxEvent.deleteMany({ where: { tenantId: { in: [tenantA, tenantB] } } }));
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    if (app !== undefined) await app.close();
    await prisma.$disconnect();
  }, TIMEOUT_MS);

  it('gives each tenant the contract views, confined to its own rows', async () => {
    const doql = app.get(DoqlService);
    const ch = app.get(ClickHouseService);
    await doql.provision(tenantA);
    await doql.provision(tenantB);
    for (const view of DOQL_VIEW_NAMES) {
      const described = await ch.query<{ name: string; type: string }>('doql.itest.describe', 'DESCRIBE TABLE ' + doqlIdentifier(tenantA) + '.' + view, {});
      expect(described.map((d) => ({ name: d.name, type: d.type })), view).toEqual(DOQL_VIEWS[view]);
    }

    const a = await doql.run(tenantA, 'SELECT name FROM cis ORDER BY name;;', 'graphql');
    expect(a.columns).toEqual([{ name: 'name', type: 'String' }]);
    expect(a.rows).toEqual([['a-srv-1'], ['a-srv-2']]);
    expect(a).toMatchObject({ rowCount: 2, truncated: false });
    const b = await doql.run(tenantB, "SELECT name, JSONExtractString(attributes, 'os') AS os FROM cis", 'rest');
    expect(b.rows).toEqual([['b-srv-1', 'linux']]);
  }, TIMEOUT_MS);

  it('refuses what lies outside the tenant views, writes and raised limits', async () => {
    const doql = app.get(DoqlService);
    const ch = app.get(ClickHouseService);
    expect(await rejected(doql.run(tenantA, 'SELECT count() FROM ' + ch.database + '.ci_history', 'graphql'))).toMatch(/privileges/u);
    expect(await rejected(doql.run(tenantA, 'SELECT name FROM ' + doqlIdentifier(tenantB) + '.cis', 'graphql'))).toMatch(/privileges/u);
    expect(await rejected(doql.run(tenantA, 'CREATE TABLE x (a Int8) ENGINE = Memory', 'graphql'))).toMatch(/readonly|privileges/iu);
    expect(await rejected(doql.run(tenantA, 'SELECT 1 SETTINGS max_execution_time = 100000', 'graphql'))).toMatch(/readonly/iu);
    expect(await rejected(doql.run(tenantA, 'SELEC name FROM cis', 'graphql'))).toMatch(/Syntax error/iu);
  }, TIMEOUT_MS);

  it('cuts a long result at the row limit', async () => {
    const long = await app.get(DoqlService).run(tenantA, 'SELECT name, r FROM cis ARRAY JOIN range(' + String(REPEAT) + ') AS r', 'graphql');
    expect(long).toMatchObject({ rowCount: DOQL.maxRows, truncated: true });
    expect(long.rows).toHaveLength(DOQL.maxRows);
  }, TIMEOUT_MS);

  it('saves, finds, renames and deletes a query, refusing a duplicate name', async () => {
    const doql = app.get(DoqlService);
    const saved = await doql.save(tenantA, ACTOR, null, { name: 'Servers', description: 'every host', sql: 'SELECT name FROM cis' });
    expect(saved).toMatchObject({ name: 'Servers', createdBy: ACTOR });
    expect((await doql.byName(tenantA, 'Servers')).sql).toBe('SELECT name FROM cis');
    await expect(doql.byName(tenantB, 'Servers')).rejects.toThrow(/not found/u);
    expect(await rejected(doql.save(tenantA, ACTOR, null, { name: 'Servers', description: '', sql: 'SELECT 1' }))).toMatch(/already exists/u);
    const renamed = await doql.save(tenantA, ACTOR, saved.id, { name: 'Hosts', description: '', sql: 'SELECT name FROM cis ORDER BY name' });
    expect((await doql.queries(tenantA)).map((q) => q.name)).toEqual(['Hosts']);
    expect(await doql.delete(tenantA, ACTOR, renamed.id)).toBe(true);
    expect(await doql.queries(tenantA)).toEqual([]);
    const audits = await prisma.outboxEvent.findMany({ where: { tenantId: tenantA, type: 'openmap.audit.action' }, select: { envelope: true } });
    expect(audits.map((e) => (e.envelope as { data: { action: string } }).data.action).sort()).toEqual(['doql.query.deleted', 'doql.query.saved', 'doql.query.saved']);
  }, TIMEOUT_MS);
});
