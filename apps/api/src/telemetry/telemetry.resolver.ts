// REQ-UI-027 REQ-PERF-006 — Query.telemetryFleet and FleetRow.ci (from the snapshot when the page asks only for what it holds).
import { Args, Info, Parent, Query, ResolveField, Resolver } from '@nestjs/graphql';
import { Kind, type GraphQLResolveInfo } from 'graphql';
import { TELEMETRY } from '@openmap/constants';
import { CI_LAYERS, FLEET_SORTS } from '@openmap/contracts';
import { z } from 'zod';
import type { CiRecord } from '../ci/ci.types.js';
import { parseInput } from '../common/validation.js';
import { TenantContext } from '../tenant/tenant.context.js';
import { TelemetryService, type FleetPageView, type FleetRowView } from './telemetry.service.js';

const filterSchema = z.object({
  layers: z.array(z.enum(CI_LAYERS)).nullish(),
  health: z.array(z.enum(['healthy', 'degraded', 'down', 'unknown'])).nullish(),
  text: z.string().nullish(),
});
const pageSchema = z.object({
  sort: z.enum(FLEET_SORTS).nullish(),
  first: z.number().int().min(0).max(TELEMETRY.maxPageSize).nullish(),
  offset: z.number().int().min(0).nullish(),
});

@Resolver()
export class TelemetryResolver {
  constructor(
    private readonly service: TelemetryService,
    private readonly tenant: TenantContext,
  ) {}

  @Query('telemetryFleet')
  telemetryFleet(@Args('filter') filter: unknown, @Args('sort') sort: unknown, @Args('first') first: unknown, @Args('offset') offset: unknown): Promise<FleetPageView> {
    const f = parseInput(filterSchema, filter ?? {}, 'FleetFilter');
    const p = parseInput(pageSchema, { sort, first, offset }, 'telemetryFleet');
    return this.service.fleet(
      this.tenant.tenantId,
      { layers: f.layers ?? null, health: f.health ?? null, text: f.text ?? null },
      p.sort ?? 'health',
      p.first ?? TELEMETRY.defaultPageSize,
      p.offset ?? 0,
    );
  }
}

/** REQ-PERF-006: the CI fields a fleet row carries itself; a page selecting only these never loads the CI records. */
const SNAPSHOT_CI_FIELDS = new Set(['id', 'name', 'displayName', 'code', 'type', 'layer', '__typename']);

/** The CI as the snapshot holds it, for a selection within SNAPSHOT_CI_FIELDS. */
export interface FleetCiSummary {
  id: string;
  name: string;
  displayName: string;
  code: string;
  type: string;
  layer: string;
}

/** Whether a field's selection names only fields of the snapshot (fragments and nested selections fall back). */
export function selectsOnly(info: GraphQLResolveInfo, allowed: ReadonlySet<string>): boolean {
  for (const node of info.fieldNodes) {
    for (const selection of node.selectionSet?.selections ?? []) {
      if (selection.kind !== Kind.FIELD || selection.selectionSet !== undefined || !allowed.has(selection.name.value)) return false;
    }
  }
  return true;
}

@Resolver('FleetRow')
export class FleetRowFieldsResolver {
  constructor(private readonly tenant: TenantContext) {}

  @ResolveField('ci')
  async ci(@Parent() row: FleetRowView, @Info() info: GraphQLResolveInfo): Promise<CiRecord | FleetCiSummary> {
    if (selectsOnly(info, SNAPSHOT_CI_FIELDS)) return { id: row.ciId, name: row.ciName, displayName: row.name, code: row.code, type: row.type, layer: row.layer };
    const ci = await this.tenant.loaders.ci.load(row.ciId);
    if (ci === null) throw new Error('fleet row ' + row.ciId + ' names a CI that no longer exists');
    return ci;
  }
}
