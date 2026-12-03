// T-674 REQ-UI-023 (ADR-080) — the Insights+ datasets against the compose ClickHouse, with two tenants of its own:
// every virtual dataset's SQL runs, carries tenant_id, and filtered the way the guest token filters it
// (`tenant_id = '<tenant>'`) returns that tenant's rows only, with the names its joins add (host, rack, service).
// Superset itself is exercised by the e2e (T-675); CI's integration job runs without it.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';

process.env['REPORTS_SCHEDULE_INTERVAL_MS'] = '0';
process.env['IMPACT_VALIDATION_INTERVAL_MS'] = '0';
process.env['ANOMALY_INTERVAL_MS'] = '0';
const { AppModule } = await import('../app.module.js');
const { ClickHouseService, clickhouseTime } = await import('../db/clickhouse.service.js');
const { datasetSpecs } = await import('./analytics.service.js');

const TIMEOUT_MS = 120_000;
const tenantA = randomUUID();
const tenantB = randomUUID();
const HOST_CPU = 40;
const RACK_WATTS = 1200;
const SUBNET_PEAK = 70;
const SLA_LEFT = 12;
const DOWN_SECONDS = 3_600;
let app: NestFastifyApplication;

function ci(tenantId: string, type: string, layer: string, name: string): Record<string, unknown> & { ci_id: string } {
  const now = clickhouseTime(new Date());
  return {
    tenant_id: tenantId, ci_id: randomUUID(), type, layer, lifecycle: 'discovered', name, display_name: name, identity_key: 'bi:' + name, identity: '{}', attributes: '{}', tags: [],
    user_label: '', source_collector_id: 'itest', source_node_id: 'itest', source_run_id: randomUUID(), source_confidence: 1, observed_at: now, valid_from: now, valid_to: null, checksum: 'c'.repeat(64),
  };
}

function sample(tenantId: string, ciId: string, metric: string, value: number, labels: Record<string, string> = {}): Record<string, unknown> {
  return { tenant_id: tenantId, ci_id: ciId, metric, ts: clickhouseTime(new Date()), value, unit: '', labels, source_run_id: randomUUID() };
}

describe('Insights+ datasets (integration)', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), { logger: ['error', 'warn'] });
    await app.init();
    const ch = app.get(ClickHouseService);
    const host = ci(tenantA, 'host', 'hardware', 'bi-host-a');
    const rack = ci(tenantA, 'rack', 'dc', 'BI-RACK-A');
    const service = ci(tenantA, 'business_service', 'services', 'BI Payments');
    const subnet = ci(tenantA, 'subnet', 'network_security', '10.9.0.0/24');
    const hostB = ci(tenantB, 'host', 'hardware', 'bi-host-b');
    await ch.insert('ci_history', [host, rack, service, subnet, hostB]);
    await ch.insert('metrics', [
      sample(tenantA, host.ci_id, 'host.cpu.utilisation_percent', HOST_CPU),
      sample(tenantA, rack.ci_id, 'dcim.power.watts', RACK_WATTS, { rack: 'BI-RACK-A', pdu: 'BI-PDU-1' }),
      sample(tenantA, subnet.ci_id, 'ipam.subnet.utilisation_percent', SUBNET_PEAK, { cidr: '10.9.0.0/24', vrf: 'global' }),
      sample(tenantB, hostB.ci_id, 'host.cpu.utilisation_percent', HOST_CPU),
    ]);
    // ADR-085: an hour down, then degraded until now; each change carries how long the service stayed in it.
    const degradedAt = new Date();
    await ch.insert('service_health_history', [
      { tenant_id: tenantA, service_ci_id: service.ci_id, health: 'down', score: 0, cause_ci_id: null, sla_budget_remaining_minutes: null, ts: clickhouseTime(new Date(degradedAt.getTime() - DOWN_SECONDS * 1000)) },
      { tenant_id: tenantA, service_ci_id: service.ci_id, health: 'degraded', score: 0.5, cause_ci_id: null, sla_budget_remaining_minutes: SLA_LEFT, ts: clickhouseTime(degradedAt) },
    ]);
  }, TIMEOUT_MS);

  afterAll(async () => {
    const ch = app.get(ClickHouseService);
    const tenants = "('" + tenantA + "', '" + tenantB + "')";
    for (const table of ['ci_history', 'metrics', 'metrics_latest', 'service_health_history', 'subnet_utilisation_daily', 'layer_counts_daily'])
      await ch.command('analytics.itest.cleanup', 'DELETE FROM ' + ch.database + '.' + table + ' WHERE tenant_id IN ' + tenants);
    if (app !== undefined) await app.close();
  }, TIMEOUT_MS);

  async function rows(name: string, tenantId: string): Promise<Array<Record<string, unknown>>> {
    const ch = app.get(ClickHouseService);
    const spec = datasetSpecs(ch.database).find((d) => d.name === name);
    if (spec?.sql === null || spec === undefined) throw new Error('no virtual dataset ' + name);
    return ch.query<Record<string, unknown>>('analytics.itest.' + name, 'SELECT * FROM (' + spec.sql + ") WHERE tenant_id = '" + tenantId + "'", {});
  }

  it('runs every virtual dataset with the guest token filter', async () => {
    const ch = app.get(ClickHouseService);
    for (const spec of datasetSpecs(ch.database).filter((d) => d.sql !== null)) {
      const found = await rows(spec.name, tenantA);
      for (const r of found) expect(r['tenant_id'], spec.name).toBe(tenantA);
    }
  }, TIMEOUT_MS);

  it('returns the tenant rows with the names its joins add', async () => {
    expect((await rows('openmap_ci_current', tenantA)).map((r) => r['name']).sort()).toEqual(['10.9.0.0/24', 'BI Payments', 'BI-RACK-A', 'bi-host-a']);
    expect((await rows('openmap_ci_current', tenantB)).map((r) => r['name'])).toEqual(['bi-host-b']);
    expect(await rows('openmap_host_cpu', tenantA)).toEqual([expect.objectContaining({ host: 'bi-host-a', utilisation: HOST_CPU })]);
    expect(await rows('openmap_rack_power', tenantA)).toEqual([expect.objectContaining({ rack: 'BI-RACK-A', pdu: 'BI-PDU-1', watts: RACK_WATTS })]);
    expect(await rows('openmap_subnet_utilisation', tenantA)).toEqual([expect.objectContaining({ cidr: '10.9.0.0/24', utilisation_max: SUBNET_PEAK })]);
    const health = await rows('openmap_service_health', tenantA);
    // The hour down is one row, or two when it straddles midnight; Int64 comes back from ClickHouse's JSON as a string.
    const down = health.filter((r) => r['health'] === 'down');
    expect(down.every((r) => r['service'] === 'BI Payments')).toBe(true);
    expect(down.reduce((sum, r) => sum + Number(r['seconds']), 0)).toBe(DOWN_SECONDS);
    expect(health.find((r) => r['health'] === 'degraded')).toEqual(expect.objectContaining({ service: 'BI Payments', sla_budget_remaining_minutes: SLA_LEFT }));
    expect(await rows('openmap_service_health', tenantB)).toEqual([]);
  }, TIMEOUT_MS);

  it('counts the estate alive each day by layer (ADR-085)', async () => {
    const today = (await rows('openmap_layer_counts', tenantA)).map((r) => ({ layer: r['layer'], cis: Number(r['cis']) }));
    expect(today.sort((a, b) => String(a.layer).localeCompare(String(b.layer)))).toEqual([
      { layer: 'dc', cis: 1 },
      { layer: 'hardware', cis: 1 },
      { layer: 'network_security', cis: 1 },
      { layer: 'services', cis: 1 },
    ]);
  }, TIMEOUT_MS);
});
