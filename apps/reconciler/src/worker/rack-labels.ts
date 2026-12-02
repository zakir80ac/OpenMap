// REQ-DCIM-010 — power samples get the rack's CI id. Collectors label a `dcim.power.watts` sample with the rack's name
// (`rack`); the hourly rack rollup (power_by_rack_hourly, packages/db/clickhouse) keys on the rack's CI id (`rack_id`),
// which only the CMDB knows. Before the dispatcher writes metric rows it resolves each name against the tenant's
// current racks: a name that matches exactly one rack gets its id; an unknown or ambiguous name is left as it is.
// Resolved names are cached for the process (racks are long-lived); misses are asked again on the next batch.
import { RECONCILER } from '@openmap/constants';
import { POWER_METRICS } from '@openmap/contracts';
import type { PrismaClient } from '@openmap/db';

export interface LabelledRow {
  tenant_id: string;
  metric: string;
  labels: Record<string, string>;
}

/** Rack ids of the given names in a tenant, for the names that match exactly one current rack. */
export type RackLookup = (tenantId: string, names: readonly string[]) => Promise<ReadonlyMap<string, string>>;

export function rackLookupFromPostgres(prisma: PrismaClient): RackLookup {
  const cache = new Map<string, string>();
  return async (tenantId, names) => {
    const found = new Map<string, string>();
    const missing: string[] = [];
    for (const name of names) {
      const hit = cache.get(tenantId + '\u0000' + name);
      if (hit === undefined) missing.push(name);
      else found.set(name, hit);
    }
    if (missing.length === 0) return found;
    const rows = await prisma.$queryRaw<Array<{ name: string; id: string }>>`
      SELECT name, min(id::text) AS id FROM cis
      WHERE "tenantId" = ${tenantId}::uuid AND type = 'rack' AND "validTo" IS NULL AND name = ANY(${missing}::text[])
      GROUP BY name HAVING count(*) = 1`;
    for (const r of rows) {
      cache.set(tenantId + '\u0000' + r.name, r.id);
      found.set(r.name, r.id);
    }
    return found;
  };
}

function needsRack(row: LabelledRow): boolean {
  return row.metric === POWER_METRICS.pdu && (row.labels[RECONCILER.rackLabel] ?? '') !== '' && (row.labels[RECONCILER.rackIdLabel] ?? '') === '';
}

/** The rows with `rack_id` added where the rack name resolves; rows needing nothing are returned as they are. */
export async function labelRacks<R extends LabelledRow>(rows: readonly R[], lookup: RackLookup): Promise<R[]> {
  const namesByTenant = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!needsRack(row)) continue;
    const names = namesByTenant.get(row.tenant_id) ?? new Set<string>();
    names.add(row.labels[RECONCILER.rackLabel] ?? '');
    namesByTenant.set(row.tenant_id, names);
  }
  if (namesByTenant.size === 0) return [...rows];
  const resolved = new Map<string, ReadonlyMap<string, string>>();
  for (const [tenantId, names] of namesByTenant) resolved.set(tenantId, await lookup(tenantId, [...names]));
  return rows.map((row) => {
    if (!needsRack(row)) return row;
    const id = resolved.get(row.tenant_id)?.get(row.labels[RECONCILER.rackLabel] ?? '');
    return id === undefined ? row : { ...row, labels: { ...row.labels, [RECONCILER.rackIdLabel]: id } };
  });
}
