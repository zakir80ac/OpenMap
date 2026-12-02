// REQ-UI-022 (ADR-079) — DOQL: read-only SQL over the tenant's data in ClickHouse.
// - The tenant's database of views and its user are provisioned on first use in this process (packages/db doql.ts;
//   idempotent, so a new view or limit reaches every tenant after a deploy).
// - A query runs as the tenant's user, so ClickHouse itself confines it to the tenant's views and to the DOQL limits
//   (read-only, time, memory, rows, concurrency); the SQL is not parsed here. Its password is derived, never stored:
//   HMAC-SHA256 of the tenant id under the ClickHouse service password.
// - A query ClickHouse rejects (syntax, unknown name, a table outside the views, a limit) answers with ClickHouse's
//   message as a bad request; anything else is a server error.
// - Queries may be saved by name for the tenant; saving and deleting are audited.
import { createHmac } from 'node:crypto';
import { BadRequestException, Inject, Injectable, Logger, NotFoundException, type OnModuleDestroy } from '@nestjs/common';
import { ClickHouseError, createClient, type ClickHouseClient } from '@clickhouse/client';
import { DOQL, TIME } from '@openmap/constants';
import { DOQL_VIEW_NAMES, DOQL_VIEWS, doqlIdentifier, doqlStatement, type DoqlColumn, type DoqlQueryValue, type DoqlResult, type DoqlValue } from '@openmap/contracts';
import { clickhouseOptions, doqlStatements, Prisma } from '@openmap/db';
import { withSpan } from '@openmap/telemetry';
import { ENV, type Env } from '../config/env.module.js';
import { ClickHouseService } from '../db/clickhouse.service.js';
import { PrismaService } from '../db/prisma.service.js';
import { TRACER_NAME } from '../metrics/graphql-metrics.hook.js';
import { MetricsService } from '../metrics/metrics.service.js';
import { OutboxService } from '../outbox/outbox.service.js';

export type DoqlSource = 'graphql' | 'rest';

export interface DoqlViewInfo {
  name: string;
  columns: readonly DoqlColumn[];
}

export interface DoqlQueryView {
  id: string;
  name: string;
  description: string;
  sql: string;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}


type QueryRow = Prisma.DoqlQueryGetPayload<object>;

function view(r: QueryRow): DoqlQueryView {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    sql: r.sql,
    createdBy: r.createdBy,
    updatedBy: r.updatedBy,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

@Injectable()
export class DoqlService implements OnModuleDestroy {
  private readonly logger = new Logger(DoqlService.name);
  private readonly clients = new Map<string, ClickHouseClient>();
  private readonly provisioned = new Map<string, Promise<void>>();

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly clickhouse: ClickHouseService,
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
    private readonly metrics: MetricsService,
  ) {}

  /** The views a tenant's queries can read, with their columns. */
  schema(): DoqlViewInfo[] {
    return DOQL_VIEW_NAMES.map((name) => ({ name, columns: DOQL_VIEWS[name] }));
  }

  private password(tenantId: string): string {
    return createHmac('sha256', this.env.CLICKHOUSE_PASSWORD).update(DOQL.passwordContext + tenantId).digest('hex');
  }

  /** Gives the tenant its DOQL database, views and user, once per process (a failure is retried on the next query). */
  provision(tenantId: string): Promise<void> {
    const known = this.provisioned.get(tenantId);
    if (known !== undefined) return known;
    const work = (async () => {
      const statements = doqlStatements({ source: this.clickhouse.database, definer: this.env.CLICKHOUSE_USER, tenantId, password: this.password(tenantId) });
      for (const sql of statements) await this.clickhouse.command('doql.provision', sql);
      this.logger.log('DOQL provisioned for tenant ' + tenantId);
    })();
    this.provisioned.set(tenantId, work);
    work.catch(() => this.provisioned.delete(tenantId));
    return work;
  }

  private client(tenantId: string): ClickHouseClient {
    let client = this.clients.get(tenantId);
    if (client === undefined) {
      const name = doqlIdentifier(tenantId);
      client = createClient({ ...clickhouseOptions(this.env), username: name, password: this.password(tenantId), database: name });
      this.clients.set(tenantId, client);
    }
    return client;
  }

  /** Runs one read-only statement as the tenant and returns at most DOQL.maxRows rows. */
  async run(tenantId: string, sql: string, source: DoqlSource): Promise<DoqlResult> {
    let status: 'ok' | 'rejected' | 'error' = 'ok';
    try {
      await this.provision(tenantId);
      const started = Date.now();
      const body = await withSpan(TRACER_NAME, 'doql.run', { 'openmap.tenant': tenantId, 'openmap.doql.source': source }, async () => {
        const result = await this.client(tenantId).query({ query: doqlStatement(sql), format: 'JSONCompact' });
        return result.json<DoqlValue[]>();
      });
      const truncated = body.data.length > DOQL.maxRows;
      const rows = truncated ? body.data.slice(0, DOQL.maxRows) : body.data;
      return {
        columns: (body.meta ?? []).map((m) => ({ name: m.name, type: m.type })),
        rows,
        rowCount: rows.length,
        truncated,
        elapsedMs: body.statistics === undefined ? Date.now() - started : Math.round(body.statistics.elapsed * TIME.msPerSecond),
        rowsRead: body.statistics?.rows_read ?? 0,
      };
    } catch (error) {
      if (error instanceof ClickHouseError) {
        status = 'rejected';
        throw new BadRequestException('DOQL: ' + error.message);
      }
      status = 'error';
      throw error;
    } finally {
      this.metrics.doqlQueries.inc({ source, status });
    }
  }

  async queries(tenantId: string): Promise<DoqlQueryView[]> {
    const rows = await this.prisma.client.doqlQuery.findMany({ where: { tenantId }, orderBy: { name: 'asc' }, take: DOQL.savedQueriesLimit });
    return rows.map(view);
  }

  /** The tenant's saved query of this name. */
  async byName(tenantId: string, name: string): Promise<DoqlQueryView> {
    const row = await this.prisma.client.doqlQuery.findUnique({ where: { tenantId_name: { tenantId, name } } });
    if (row === null) throw new NotFoundException('DOQL query "' + name + '" not found');
    return view(row);
  }

  async save(tenantId: string, actor: string, id: string | null, input: DoqlQueryValue): Promise<DoqlQueryView> {
    try {
      return await this.outbox.transaction(tenantId, async ({ tx, emit }) => {
        let row: QueryRow;
        if (id === null) {
          row = await tx.doqlQuery.create({ data: { tenantId, name: input.name, description: input.description, sql: input.sql, createdBy: actor, updatedBy: actor } });
        } else {
          const found = await tx.doqlQuery.findFirst({ where: { id, tenantId }, select: { id: true } });
          if (found === null) throw new NotFoundException('DOQL query ' + id + ' not found');
          row = await tx.doqlQuery.update({ where: { id }, data: { name: input.name, description: input.description, sql: input.sql, updatedBy: actor } });
        }
        await emit({ type: 'openmap.audit.action', subject: row.id, data: { action: 'doql.query.saved', name: row.name, by: actor } });
        return view(row);
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new BadRequestException('a DOQL query named "' + input.name + '" already exists');
      throw error;
    }
  }

  async delete(tenantId: string, actor: string, id: string): Promise<boolean> {
    await this.outbox.transaction(tenantId, async ({ tx, emit }) => {
      const deleted = await tx.doqlQuery.deleteMany({ where: { id, tenantId } });
      if (deleted.count === 0) throw new NotFoundException('DOQL query ' + id + ' not found');
      await emit({ type: 'openmap.audit.action', subject: id, data: { action: 'doql.query.deleted', by: actor } });
    });
    return true;
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all([...this.clients.values()].map((c) => c.close()));
  }
}
