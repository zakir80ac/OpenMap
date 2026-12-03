// T-691 REQ-UI-017 REQ-UI-023 (ADR-085) — discovery runs reach the analytics warehouse: the dispatcher copies the collector
// run a job completion or failure names into ClickHouse `discovery_runs`, and the backfill copies the runs already
// recorded, a page at a time.
import { describe, expect, it, vi } from 'vitest';
import type { ClickHouseClient } from '@clickhouse/client';
import type { EventEnvelope } from '@openmap/contracts';
import type { PrismaClient } from '@openmap/db';
import type { GraphRepository } from '@openmap/graph';
import { backfillDiscoveryRuns, runIdsFromEvents, toDiscoveryRunRow } from './discovery-runs.js';
import { dispatchOnce, type Sinks } from './dispatcher.js';

const tenantId = '2b2c6a7e-0f6d-4c0b-9d7e-2a1f3b4c5d6e';
const jobId = '3c2c6a7e-0f6d-4c0b-9d7e-2a1f3b4c5d6e';
const runId = '4c2c6a7e-0f6d-4c0b-9d7e-2a1f3b4c5d6e';
const otherRunId = '5c2c6a7e-0f6d-4c0b-9d7e-2a1f3b4c5d6e';

const run = {
  id: runId,
  tenantId,
  jobId,
  collectorId: 'snmp-v3',
  nodeId: 'node-hq-01',
  status: 'partial',
  startedAt: new Date('2026-12-01T08:00:00.000Z'),
  finishedAt: new Date('2026-12-01T08:00:04.250Z'),
  targetsAttempted: 12,
  targetsReached: 10,
  cisEmitted: 40,
  relationshipsEmitted: 55,
  durationMs: 4250,
  errors: [{ target: { kind: 'ip', value: '10.0.0.9' }, code: 'timeout', message: 'no answer' }],
};

function event(id: string, type: EventEnvelope['type'], data: Record<string, unknown>): EventEnvelope {
  return {
    specversion: '1.0',
    id,
    source: '/openmap/scheduler',
    type,
    subject: jobId,
    time: '2026-12-01T08:00:05.000Z',
    datacontenttype: 'application/json',
    dataschema: 'https://openmap.dev/contracts/event-envelope/0.1.0',
    tenantid: tenantId,
    data,
  };
}

describe('discovery runs in ClickHouse', () => {
  it('takes the run ids of job completions and failures only, once each', () => {
    const events = [
      event('a1000000-0000-4000-8000-000000000001', 'openmap.discovery.job.completed', { runId, status: 'partial' }),
      event('a1000000-0000-4000-8000-000000000002', 'openmap.discovery.job.failed', { runId: otherRunId, status: 'failed' }),
      event('a1000000-0000-4000-8000-000000000003', 'openmap.discovery.job.completed', { runId }),
      event('a1000000-0000-4000-8000-000000000004', 'openmap.discovery.job.started', { runId: otherRunId }),
      event('a1000000-0000-4000-8000-000000000005', 'openmap.discovery.job.completed', { runId: 'not-a-uuid' }),
    ];
    expect(runIdsFromEvents(events)).toEqual([runId, otherRunId]);
  });

  it('maps a collector run to a discovery_runs row', () => {
    expect(toDiscoveryRunRow(run)).toEqual({
      tenant_id: tenantId,
      run_id: runId,
      job_id: jobId,
      collector_id: 'snmp-v3',
      node_id: 'node-hq-01',
      status: 'partial',
      started_at: '2026-12-01 08:00:00.000',
      finished_at: '2026-12-01 08:00:04.250',
      targets_attempted: 12,
      targets_reached: 10,
      cis_emitted: 40,
      relationships_emitted: 55,
      duration_ms: 4250,
      error_count: 1,
      errors: JSON.stringify(run.errors),
    });
    expect(toDiscoveryRunRow({ ...run, errors: null }).error_count).toBe(0);
  });

  it('writes the run of a delivered job completion beside its event', async () => {
    const completed = event('a1000000-0000-4000-8000-000000000010', 'openmap.discovery.job.completed', { runId, status: 'partial', cis: 40, relationships: 55, errors: 1 });
    const findMany = vi.fn(async () => [run]);
    const prisma = {
      $queryRaw: vi.fn(async () => [{ sequence: 1n, eventId: completed.id, pending: ['clickhouse'], envelope: completed }]),
      collectorRun: { findMany },
      outboxEvent: { updateMany: vi.fn(async () => ({ count: 1 })), update: vi.fn(async () => ({})) },
    } as unknown as PrismaClient;
    const insert = vi.fn(async () => ({}));
    const sinks: Sinks = {
      graph: { applyBatch: vi.fn(async () => ({ cis: 0, relationships: 0, unmatchedRelationshipIds: [] })) } as unknown as GraphRepository,
      clickhouse: { insert } as unknown as ClickHouseClient,
      search: { indexCis: vi.fn(async () => undefined), dropTenant: vi.fn(async () => undefined) },
      stream: { publish: vi.fn(async () => undefined), publishMany: vi.fn(async () => undefined), close: vi.fn(async () => undefined) },
    };
    const report = await dispatchOnce(prisma, sinks, 'openmap', { dispatcherId: 'itest' });

    expect(report).toMatchObject({ claimed: 1, delivered: 1, failures: [] });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: [runId] } } }));
    const tables = (insert.mock.calls as unknown as Array<[{ table: string; values: unknown[] }]>).map((c) => c[0]);
    expect(tables.map((t) => t.table).sort()).toEqual(['openmap.discovery_runs', 'openmap.events']);
    expect(tables.find((t) => t.table === 'openmap.discovery_runs')?.values).toEqual([toDiscoveryRunRow(run)]);
  });

  it('backfills every recorded run a page at a time', async () => {
    const second = { ...run, id: otherRunId };
    const findMany = vi.fn().mockResolvedValueOnce([run]).mockResolvedValueOnce([second]).mockResolvedValueOnce([]);
    const prisma = { collectorRun: { findMany } } as unknown as PrismaClient;
    const insert = vi.fn(async () => ({}));
    const report = await backfillDiscoveryRuns(prisma, { insert } as unknown as ClickHouseClient, 'openmap', 1, tenantId);

    expect(report).toEqual({ runs: 2 });
    expect(insert).toHaveBeenCalledTimes(2);
    expect(findMany.mock.calls[0]?.[0]).toMatchObject({ where: { tenantId }, take: 1 });
    expect(findMany.mock.calls[1]?.[0]).toMatchObject({ cursor: { id: runId }, skip: 1 });
  });
});
