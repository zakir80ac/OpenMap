// T-677 REQ-DCIM-010 — rack labelling on the compose Postgres and ClickHouse, in a tenant of its own: a power sample
// naming a rack that is unique among the tenant's current racks is stored with that rack's id and reaches the hourly
// rack rollup (power_by_rack_hourly, through its materialised view); a name two racks share stays unresolved and adds
// nothing to the rollup.
import { randomUUID } from 'node:crypto';
import { createClient } from '@clickhouse/client';
import { loadEnv } from '@openmap/config';
import { clickhouseOptions, createPrismaClient } from '@openmap/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { labelRacks, rackLookupFromPostgres } from './rack-labels.js';

const env = loadEnv();
const prisma = createPrismaClient(env);
const ch = createClient(clickhouseOptions(env));
const organizationId = randomUUID();
const tenantId = randomUUID();
const TIMEOUT_MS = 120_000;
const WATTS = 2400;
let uniqueRackId = '';

async function rack(name: string, room: string): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  const identity = { roomRef: room, name };
  await prisma.ci.create({
    data: {
      id, tenantId, type: 'rack', identity, identityKey: room + '|' + name + '|' + id.slice(0, 8), name, displayName: name, code: 'R10-' + id.slice(0, 6).toUpperCase(), layer: 'dc',
      lifecycle: 'discovered', attributes: {}, tags: [], sourceCollectorId: 'itest', sourceNodeId: 'itest', sourceRunId: randomUUID(), sourceConfidence: 1, observedAt: now, validFrom: now, checksum: 'c'.repeat(64),
    },
  });
  return id;
}

function chTime(d: Date): string {
  return d.toISOString().replace('T', ' ').replace('Z', '');
}

describe('rack labelling of power samples (integration)', () => {
  beforeAll(async () => {
    await prisma.organization.create({ data: { id: organizationId, name: 'DCIM-010 org', industry: 'test', timeZone: 'UTC', defaultLocale: 'en', regulatoryScope: [], airGapped: true } });
    await prisma.tenant.create({ data: { id: tenantId, organizationId, name: 'DCIM-010', slug: 'dcim010-' + tenantId.slice(0, 8) } });
    uniqueRackId = await rack('R10-UNIQUE', 'ROOM-1');
    await rack('R10-TWICE', 'ROOM-1');
    await rack('R10-TWICE', 'ROOM-2');
  }, TIMEOUT_MS);

  afterAll(async () => {
    for (const table of ['metrics', 'metrics_latest', 'power_by_rack_hourly'])
      await ch.command({ query: 'DELETE FROM ' + env.CLICKHOUSE_DB + '.' + table + " WHERE tenant_id = '" + tenantId + "'" });
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.$disconnect();
    await ch.close();
  }, TIMEOUT_MS);

  it('stores a unique rack id with the sample and fills the hourly rollup from it', async () => {
    const ts = chTime(new Date());
    const sample = (rackName: string): { tenant_id: string; ci_id: string; metric: string; ts: string; value: number; unit: string; labels: Record<string, string>; source_run_id: string } => ({
      tenant_id: tenantId, ci_id: randomUUID(), metric: 'dcim.power.watts', ts, value: WATTS, unit: 'W', labels: { rack: rackName, pdu: 'PDU-' + rackName }, source_run_id: randomUUID(),
    });
    const rows = await labelRacks([sample('R10-UNIQUE'), sample('R10-TWICE'), sample('R10-NOWHERE')], rackLookupFromPostgres(prisma));
    expect(rows.map((r) => r.labels['rack_id'] ?? null)).toEqual([uniqueRackId, null, null]);
    await ch.insert({ table: env.CLICKHOUSE_DB + '.metrics', values: rows, format: 'JSONEachRow', clickhouse_settings: { async_insert: 0 } });

    const rollup = await (
      await ch.query({
        query: 'SELECT toString(rack_ci_id) AS rack, maxMerge(watts_max) AS peak, countMerge(samples) AS n FROM ' + env.CLICKHOUSE_DB + '.power_by_rack_hourly WHERE tenant_id = {t:UUID} GROUP BY rack',
        query_params: { t: tenantId },
        format: 'JSONEachRow',
      })
    ).json<{ rack: string; peak: number; n: string }>();
    expect(rollup).toEqual([{ rack: uniqueRackId, peak: WATTS, n: '1' }]);
  }, TIMEOUT_MS);
});
