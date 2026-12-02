// REQ-UI-022 (ADR-079) — Query.doqlSchema / runDoql / doqlQueries (analysts and above) and the saved-query mutations
// (operators). The SQL runs as the tenant's read-only ClickHouse user (DoqlService).
import { Args, Mutation, Query, Resolver } from '@nestjs/graphql';
import { doqlQueryInputSchema, doqlRunInputSchema, type DoqlResult } from '@openmap/contracts';
import { z } from 'zod';
import { Roles } from '../auth/roles.decorator.js';
import { ROLES } from '../auth/roles.js';
import { parseInput } from '../common/validation.js';
import { TenantContext } from '../tenant/tenant.context.js';
import { DoqlService, type DoqlQueryView, type DoqlViewInfo } from './doql.service.js';

const idArg = z.uuid();

@Resolver()
export class DoqlResolver {
  constructor(
    private readonly service: DoqlService,
    private readonly tenant: TenantContext,
  ) {}

  @Query('doqlSchema')
  @Roles(ROLES.analyst)
  doqlSchema(): DoqlViewInfo[] {
    return this.service.schema();
  }

  @Query('runDoql')
  @Roles(ROLES.analyst)
  runDoql(@Args('sql') sql: unknown): Promise<DoqlResult> {
    const a = parseInput(doqlRunInputSchema, { sql }, 'runDoql arguments');
    return this.service.run(this.tenant.tenantId, a.sql, 'graphql');
  }

  @Query('doqlQueries')
  @Roles(ROLES.analyst)
  doqlQueries(): Promise<DoqlQueryView[]> {
    return this.service.queries(this.tenant.tenantId);
  }

  @Mutation('saveDoqlQuery')
  @Roles(ROLES.operator)
  saveDoqlQuery(@Args('id') id: unknown, @Args('input') input: unknown): Promise<DoqlQueryView> {
    const queryId = parseInput(idArg.nullish(), id, 'DOQL query id') ?? null;
    const value = parseInput(doqlQueryInputSchema, input, 'DoqlQueryInput');
    return this.service.save(this.tenant.tenantId, this.tenant.username, queryId, value);
  }

  @Mutation('deleteDoqlQuery')
  @Roles(ROLES.operator)
  deleteDoqlQuery(@Args('id') id: unknown): Promise<boolean> {
    return this.service.delete(this.tenant.tenantId, this.tenant.username, parseInput(idArg, id, 'DOQL query id'));
  }
}
