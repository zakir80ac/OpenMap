// REQ-UI-017 REQ-UI-023 (ADR-085) — discovery runs in the analytics warehouse. The scheduler records each collector run in
// Postgres (`collector_runs`) and announces it with `openmap.discovery.job.completed|failed` (data.runId). When the
// dispatcher delivers those events to ClickHouse it copies the runs they name into `discovery_runs`, the table the
// Analytics estate dashboard, the console dashboard's discovery figures and DOQL read. `backfillDiscoveryRuns` copies the
// runs recorded before this existed; `discovery_runs` is a ReplacingMergeTree keyed by run, so copying a run twice keeps one.
import type { ClickHouseClient } from '@clickhouse/client';
import type { EventEnvelope } from '@openmap/contracts';
import type { PrismaClient } from '@openmap/db';
import { z } from 'zod';

export const DISCOVERY_RUN_EVENTS: ReadonlySet<string> = new Set(['openmap.discovery.job.completed', 'openmap.discovery.job.failed']);

export interface DiscoveryRunRow {
  tenant_id: string;
  run_id: string;
  job_id: string;
  collector_id: string;
  node_id: string;
  status: string;
  started_at: string;
  finished_at: string;
  targets_attempted: number;
  targets_reached: number;
  cis_emitted: number;
  relationships_emitted: number;
  duration_ms: number;
  error_count: number;
  errors: string;
}

/** The collector runs of the given ids, as `discovery_runs` rows. */
export type RunLookup = (runIds: readonly string[]) => Promise<DiscoveryRunRow[]>;

interface CollectorRunRecord {
  id: string;
  tenantId: string;
  jobId: string;
  collectorId: string;
  nodeId: string;
  status: string;
  startedAt: Date;
  finishedAt: Date;
  targetsAttempted: number;
  targetsReached: number;
  cisEmitted: number;
  relationshipsEmitted: number;
  durationMs: number;
  errors: unknown;
}

const runEventDataSchema = z.object({ runId: z.uuid() });

function chTime(at: Date): string {
  return at.toISOString().replace('T', ' ').replace('Z', '');
}

/** The run ids that the job completion and failure events of a batch name, once each. */
export function runIdsFromEvents(events: readonly EventEnvelope[]): string[] {
  const ids = new Set<string>();
  for (const e of events) {
    if (!DISCOVERY_RUN_EVENTS.has(e.type)) continue;
    const parsed = runEventDataSchema.safeParse(e.data);
    if (parsed.success) ids.add(parsed.data.runId);
  }
  return [...ids];
}

export function toDiscoveryRunRow(run: CollectorRunRecord): DiscoveryRunRow {
  const errors = Array.isArray(run.errors) ? run.errors : [];
  return {
    tenant_id: run.tenantId,
    run_id: run.id,
    job_id: run.jobId,
    collector_id: run.collectorId,
    node_id: run.nodeId,
    status: run.status,
    started_at: chTime(run.startedAt),
    finished_at: chTime(run.finishedAt),
    targets_attempted: run.targetsAttempted,
    targets_reached: run.targetsReached,
    cis_emitted: run.cisEmitted,
    relationships_emitted: run.relationshipsEmitted,
    duration_ms: run.durationMs,
    error_count: errors.length,
    errors: JSON.stringify(errors),
  };
}

const RUN_FIELDS = {
  id: true,
  tenantId: true,
  jobId: true,
  collectorId: true,
  nodeId: true,
  status: true,
  startedAt: true,
  finishedAt: true,
  targetsAttempted: true,
  targetsReached: true,
  cisEmitted: true,
  relationshipsEmitted: true,
  durationMs: true,
  errors: true,
} as const;

export function runLookupFromPostgres(prisma: PrismaClient): RunLookup {
  return async (runIds) => {
    if (runIds.length === 0) return [];
    const runs = await prisma.collectorRun.findMany({ where: { id: { in: [...runIds] } }, select: RUN_FIELDS });
    return runs.map(toDiscoveryRunRow);
  };
}

export interface BackfillReport {
  runs: number;
}

/** Copies every collector run (of one tenant, or all) into `discovery_runs`, a page at a time in run-id order. */
export async function backfillDiscoveryRuns(
  prisma: PrismaClient,
  clickhouse: ClickHouseClient,
  database: string,
  page: number,
  tenantId: string | null,
): Promise<BackfillReport> {
  let runs = 0;
  let cursor: string | undefined;
  for (;;) {
    const rows = await prisma.collectorRun.findMany({
      where: tenantId === null ? {} : { tenantId },
      orderBy: { id: 'asc' },
      take: page,
      select: RUN_FIELDS,
      ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
    });
    if (rows.length === 0) break;
    await clickhouse.insert({ table: database + '.discovery_runs', values: rows.map(toDiscoveryRunRow), format: 'JSONEachRow' });
    runs += rows.length;
    cursor = rows[rows.length - 1]?.id;
  }
  return { runs };
}
