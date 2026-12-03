// T-665 REQ-UI-021 (ADR-078) — standard reports and scheduled exports against the compose stack, in a tenant of its own:
// - the reports read the stores of record: CI inventory by layer and type, hardware with its serial, a warranty ending
//   in 30 days, hardware past end of support, a CI not seen for ten days, an incident of the window, software installs;
// - a weekly schedule is saved with its next run; when it is due, one tick claims it, stores its CSV under REPORTS_DIR,
//   records the run and announces it (openmap.report.exported); the next tick does not run it again;
// - a run by hand stores an XLSX; the stored file is served to its own tenant only; exports past retention are pruned.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { REPORTS, TIME } from '@openmap/constants';
import { createPrismaClient } from '@openmap/db';
import { loadEnv } from '@openmap/config';
import { retryOnDeadlock } from '../__tests__/deadlock.js';

const reportsDir = mkdtempSync(join(tmpdir(), 'openmap-reports-'));
process.env['REPORTS_DIR'] = reportsDir;
process.env['REPORTS_SCHEDULE_INTERVAL_MS'] = '0';
process.env['IMPACT_VALIDATION_INTERVAL_MS'] = '0';
process.env['ANOMALY_INTERVAL_MS'] = '0';
const { AppModule } = await import('../app.module.js');
const { ReportsService } = await import('./reports.service.js');

const env = loadEnv();
const prisma = createPrismaClient(env);
const TIMEOUT_MS = 120_000;
const organizationId = randomUUID();
const tenantId = randomUUID();
const otherTenantId = randomUUID();
const ACTOR = 'reports-itest';
const STALE_DAYS = 10;
const WARRANTY_DAYS = 30;
let app: NestFastifyApplication;

async function ci(type: 'host' | 'software_instance', name: string, attributes: Record<string, unknown>, observedAt = new Date()): Promise<string> {
  const id = randomUUID();
  const identity = { serialNumber: 'RPT-' + id.slice(0, 8) };
  await prisma.ci.create({
    data: {
      id, tenantId, type, identity, identityKey: identity.serialNumber, name, displayName: name, code: 'RPT-' + id.slice(0, 6).toUpperCase(),
      layer: type === 'host' ? 'hardware' : 'applications', lifecycle: 'discovered', attributes: attributes as object, tags: [], sourceCollectorId: 'itest', sourceNodeId: 'itest', sourceRunId: randomUUID(), sourceConfidence: 1, observedAt, validFrom: observedAt, checksum: 'c'.repeat(64),
    },
  });
  return id;
}

describe('standard reports and scheduled exports (integration)', () => {
  const now = new Date();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), { logger: ['error', 'warn'] });
    await app.init();
    await prisma.organization.create({ data: { id: organizationId, name: 'Reports org', industry: 'test', timeZone: 'UTC', defaultLocale: 'en', regulatoryScope: [], airGapped: true } });
    await prisma.tenant.create({ data: { id: tenantId, organizationId, name: 'Reports BU', slug: 'reports-' + tenantId.slice(0, 8) } });
    await prisma.tenant.create({ data: { id: otherTenantId, organizationId, name: 'Other BU', slug: 'reports-other-' + otherTenantId.slice(0, 8) } });
    const host = await ci('host', 'rpt-srv-01', { manufacturer: 'Dell', model: 'R760' });
    await ci('host', 'rpt-srv-old', { manufacturer: 'HPE', model: 'DL380' }, new Date(now.getTime() - STALE_DAYS * TIME.msPerDay));
    await ci('software_instance', 'nginx on rpt-srv-01', { name: 'nginx', version: '1.26', vendor: 'F5' });
    await ci('software_instance', 'nginx on rpt-srv-old', { name: 'nginx', version: '1.26', vendor: 'F5' });
    const warrantyEnds = new Date(now.getTime() + WARRANTY_DAYS * TIME.msPerDay).toISOString().slice(0, TIME.isoDateLength);
    await prisma.assetRecord.create({
      data: {
        tenantId, ciId: host, ciType: 'host', layer: 'hardware', source: 'discovery', assetTag: 'RPT-A1', manufacturer: 'Dell', model: 'R760', serialNumber: 'SN-RPT-1', stage: 'deployed', stageChangedAt: now,
        depreciationMethod: 'none', usefulLifeMonths: 60, residualValueAmount: 0, residualValueCurrency: 'SAR', tags: [], customFields: {},
        warranty: { provider: 'Dell', level: null, startsAt: null, endsAt: warrantyEnds, source: 'manual' },
        endOfLife: { endOfSale: null, endOfSoftwareMaintenance: null, endOfSupport: '2025-01-31', source: 'itest', verifiedAt: null },
      },
    });
    await prisma.incident.create({ data: { tenantId, title: 'RPT outage', description: 'itest', severity: 'high', state: 'resolved', source: 'itest', affectedServiceCiIds: [], correlatedEventIds: [], openedAt: new Date(now.getTime() - TIME.msPerHour), resolvedAt: now } });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await retryOnDeadlock(() => prisma.outboxEvent.deleteMany({ where: { tenantId: { in: [tenantId, otherTenantId] } } }));
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    if (app !== undefined) await app.close();
    await prisma.$disconnect();
    rmSync(reportsDir, { recursive: true, force: true });
  }, TIMEOUT_MS);

  it('computes each standard report from the stores of record', async () => {
    const service = app.get(ReportsService);
    const inventory = await service.table(tenantId, 'ci_inventory', null, now);
    expect(inventory.rows).toContainEqual(['hardware', 'host', 'discovered', 2]);
    const hardware = await service.table(tenantId, 'hardware_inventory', null, now);
    expect(hardware.rows.map((r) => [r[0], r[2], r[3]])).toEqual([
      ['rpt-srv-01', 'Dell', 'R760'],
      ['rpt-srv-old', 'HPE', 'DL380'],
    ]);
    const warranty = await service.table(tenantId, 'warranty_expiring', null, now);
    expect(warranty.days).toBe(REPORTS.defaultWarrantyDays);
    expect(warranty.rows.map((r) => [r[0], r[1], r[6]])).toEqual([['RPT-A1', 'rpt-srv-01', WARRANTY_DAYS]]);
    expect((await service.table(tenantId, 'warranty_expiring', WARRANTY_DAYS - 1, now)).rows).toEqual([]);
    const eos = await service.table(tenantId, 'end_of_support', null, now);
    expect(eos.rows.map((r) => [r[0], r[4]])).toEqual([['RPT-A1', '2025-01-31']]);
    expect(Number(eos.rows[0]?.[5])).toBeLessThan(0);
    const stale = await service.table(tenantId, 'stale_cis', null, now);
    expect(stale.rows.map((r) => [r[0], r[4]])).toEqual([['rpt-srv-old', STALE_DAYS]]);
    const incidents = await service.table(tenantId, 'incidents', null, now);
    expect(incidents.rows.map((r) => [r[0], r[1], r[6], r[7]])).toEqual([['RPT outage', 'high', 60, 'false']]);
    const software = await service.table(tenantId, 'software_installs', null, now);
    expect(software.rows).toEqual([['nginx', '1.26', 'F5', 2]]);
  }, TIMEOUT_MS);

  it('runs a due schedule once, stores and announces its export, serves it to its tenant and prunes it later', async () => {
    const service = app.get(ReportsService);
    const schedule = await service.upsertSchedule(tenantId, ACTOR, null, { reportId: 'stale_cis', days: 5, format: 'csv', cadence: 'weekly', hourUtc: 6, dayOfWeek: 1, dayOfMonth: null, enabled: true }, now);
    expect(new Date(schedule.nextRunAt).getUTCDay()).toBe(1);
    expect(new Date(schedule.nextRunAt).getTime()).toBeGreaterThan(now.getTime());

    const due = new Date(new Date(schedule.nextRunAt).getTime() + TIME.msPerHour);
    expect(await service.runDue(due)).toBe(1);
    expect(await service.runDue(due)).toBe(0);
    const [run] = await service.runs(tenantId, schedule.id, REPORTS.runsListLimit);
    expect(run).toMatchObject({ reportId: 'stale_cis', format: 'csv', trigger: 'schedule', status: 'succeeded', rows: 1, downloadPath: '/reports/runs/' + (run?.id ?? '') + '/file' });
    const file = await service.runFile(tenantId, run?.id ?? '');
    expect(file.body.toString('utf8')).toContain('rpt-srv-old');
    await expect(service.runFile(otherTenantId, run?.id ?? '')).rejects.toThrow(/not found/);
    const events = await prisma.outboxEvent.findMany({ where: { tenantId, type: REPORTS.exportedEvent }, select: { envelope: true } });
    expect(events.map((e) => (e.envelope as { data: { reportId: string; rows: number } }).data)).toEqual([expect.objectContaining({ reportId: 'stale_cis', rows: 1 })]);
    expect((await service.schedules(tenantId))[0]).toMatchObject({ lastStatus: 'succeeded' });

    const xlsx = await service.upsertSchedule(tenantId, ACTOR, null, { reportId: 'ci_inventory', days: null, format: 'xlsx', cadence: 'monthly', hourUtc: 0, dayOfWeek: null, dayOfMonth: 1, enabled: false }, now);
    const manual = await service.runSchedule(tenantId, xlsx.id, 'manual', ACTOR, now);
    expect(manual).toMatchObject({ trigger: 'manual', status: 'succeeded', format: 'xlsx' });
    expect((await service.runFile(tenantId, manual.id)).body.subarray(0, 2).toString('latin1')).toBe('PK');

    const later = new Date(now.getTime() + (REPORTS.retentionDays + 1) * TIME.msPerDay);
    expect(await service.prune(later, tenantId)).toBe(2);
    expect(existsSync(join(reportsDir, tenantId, manual.id + '.xlsx'))).toBe(false);
    expect(await service.deleteSchedule(tenantId, ACTOR, schedule.id)).toBe(true);
  }, TIMEOUT_MS);
});
