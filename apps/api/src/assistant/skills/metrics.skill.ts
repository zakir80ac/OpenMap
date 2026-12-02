// REQ-AI-007 REQ-AI-008 (ADR-028) — `metrics.latest`: measurements from ClickHouse (CPU, memory, throughput, power,
// IOPS, PUE, patch compliance), aggregated over the latest sample per CI; `metrics.series`: the same measurement over
// a rolling window ("CPU of host X over the last 7 days"), averaged into buckets with the trend from the first to
// the last bucket. The metric name is the catalogue's, never the person's words; a named CI narrows to it, a scope
// word narrows the CIs through Postgres first. Rankings come back with the CI names so the console can link them.
// A scope of many CIs (every host of a 100k estate) is read in batches of ids, because ClickHouse caps the size of
// one bound parameter; each batch returns partials that combine exactly (count, sum, min, max, top N).
import { Inject, Injectable } from '@nestjs/common';
import { ASSISTANT, BSM, TIME } from '@openmap/constants';
import { MEASUREMENTS, POWER_CONTAINER_TYPES, type RankedCi, type SkillParams, type Summary } from '@openmap/assistant';
import { POWER_METRICS, SITE_FACILITY_CI_TYPES, type CiType } from '@openmap/contracts';
import { Prisma } from '@openmap/db';
import { CI_REPOSITORY, type CiRepository } from '../../ci/ci.repository.js';
import type { CiRecord } from '../../ci/ci.types.js';
import { ClickHouseService, type QueryParams } from '../../db/clickhouse.service.js';
import { PrismaService } from '../../db/prisma.service.js';
import { AssistantCatalogueService } from '../catalogue.service.js';
import { EntityResolver } from '../entity.resolver.js';
import { failed, nameClarification, paramsOf, result, settled, startTimer, type SkillContext, type SkillOutcome } from './skill.js';

type Params = Extract<SkillParams, { skill: 'metrics.latest' }>;
type SeriesParams = Extract<SkillParams, { skill: 'metrics.series' }>;

interface AggregateRow {
  count: string | number;
  sum: number | null;
  min: number | null;
  max: number | null;
  ts_ms: string | number | null;
}

interface RankedRow {
  ci_id: string;
  v: number;
}

interface BucketRow {
  bucket_ms: string | number;
  sum: number;
  min: number;
  max: number;
  samples: string | number;
  cis: string | number;
}

interface Bucket {
  at: number;
  sum: number;
  min: number;
  max: number;
  samples: number;
  cis: number;
}

/** The CIs a step is about: the named one, or every CI of the type carrying the resolved scope values, or all (null). */
interface Scope {
  ids: string[] | null;
  named: CiRecord | null;
  filterTerms: string[];
  notes: Summary[];
}

@Injectable()
export class MetricsSkill {
  constructor(
    private readonly clickhouse: ClickHouseService,
    private readonly prisma: PrismaService,
    @Inject(CI_REPOSITORY) private readonly cis: CiRepository,
    private readonly catalogue: AssistantCatalogueService,
    private readonly resolver: EntityResolver,
  ) {}

  private async scopeOf(
    step: { type: Params['type']; names: string[]; filters: string[] },
    context: SkillContext,
  ): Promise<{ scope: Scope | null; clarification: SkillOutcome['clarification'] }> {
    const name = step.names[0];
    if (name !== undefined) {
      // "CPU of host X": the metric's subject type narrows an ambiguous name before the person is asked.
      let resolution = await this.resolver.resolve(context.tenantId, name);
      if (resolution.exact.length > 1) {
        const narrowed = await this.resolver.resolve(context.tenantId, name, [step.type]);
        if (narrowed.exact.length > 0) resolution = narrowed;
      }
      const ci = settled(resolution);
      if (ci === null) return { scope: null, clarification: nameClarification(resolution, context.question) };
      return { scope: { ids: [ci.id], named: ci, filterTerms: [], notes: [] }, clarification: null };
    }
    const resolved = await this.catalogue.resolveFilters(context.tenantId, step.filters);
    const notes: Summary[] = resolved.unresolved.map((value) => ({ kind: 'unresolvedFilter', value }));
    // Always scoped to the step's type: a metric is sampled on more than one type (every hardware CI carries the host
    // load headline, BMCs included), and "CPU of hosts" is about hosts only.
    const where =
      resolved.resolved.length === 0
        ? Prisma.sql`TRUE`
        : Prisma.join(
            resolved.resolved.map((f) => Prisma.sql`c.attributes->>${f.key} = ${f.value}`),
            ' AND ',
          );
    const rows = await this.prisma.client.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT c.id FROM cis c WHERE c."tenantId" = ${context.tenantId}::uuid AND c."validTo" IS NULL AND c.type = ${step.type}::"CiType" AND ${where}`);
    return {
      scope: { ids: rows.map((r) => r.id), named: null, filterTerms: resolved.resolved.map((f) => f.term), notes },
      clarification: null,
    };
  }

  async run(step: Params, context: SkillContext): Promise<SkillOutcome> {
    const elapsed = startTimer();
    const db = this.clickhouse.database;
    try {
      const scoped = await this.scopeOf(step, context);
      if (scoped.scope === null) return { results: [], clarification: scoped.clarification };
      const { ids, filterTerms, notes } = scoped.scope;
      // ADR-084: power is sampled on PDUs; a rack's or a site's is the sum over the PDUs inside it.
      if (step.metric === POWER_METRICS.pdu) {
        const named = scoped.scope.named;
        if (named !== null && POWER_CONTAINER_TYPES.includes(named.type)) return await this.power(step, context, [named.id], named, named.type, elapsed);
        if (named === null && POWER_CONTAINER_TYPES.includes(step.type)) return await this.power(step, context, ids, null, step.type, elapsed);
      }
      const idClause = ids === null ? '' : ' AND ci_id IN ({ids:Array(UUID)})';
      const latest = 'SELECT ci_id, argMax(value, ts) AS v, max(ts) AS t FROM ' + db + '.metrics_latest WHERE tenant_id = {tenantId:UUID} AND metric = {metric:String}' + idClause + ' GROUP BY ci_id';
      const base: QueryParams = { tenantId: context.tenantId, metric: step.metric };
      const params = evidenceParams(base, ids);
      const unit = MEASUREMENTS[step.metric].unit;
      const noteResults = notes.map((n) => result(step, 'catalogue', 'resolveFilters', { filters: step.filters }, [], 0, n));

      if (step.aggregate === 'max' || step.aggregate === 'min') {
        const descending = step.aggregate === 'max';
        const sql = 'SELECT ci_id, v FROM (' + latest + ') ORDER BY v ' + (descending ? 'DESC' : 'ASC') + ' LIMIT {topN:UInt32}';
        const countSql = 'SELECT count() AS count, toUnixTimestamp64Milli(max(t)) AS ts_ms FROM (' + latest + ')';
        const parts = await inBatches(ids, (binding) =>
          Promise.all([
            this.clickhouse.query<RankedRow>('assistant_ranked', sql, { ...base, ...binding, topN: step.topN }),
            this.clickhouse.query<{ count: string | number; ts_ms: string | number | null }>('assistant_ranked_count', countSql, { ...base, ...binding }),
          ]),
        );
        // Each batch's top N holds that batch's share of the overall top N, so the merged ranking is exact.
        const rows = parts
          .flatMap(([batchRows]) => batchRows)
          .sort((a, b) => (descending ? b.v - a.v : a.v - b.v))
          .slice(0, step.topN);
        const count = parts.reduce((n, [, [totals]]) => n + Number(totals?.count ?? 0), 0);
        const asOf = latestTs(parts.map(([, [totals]]) => totals?.ts_ms));
        const names = new Map((await this.cis.findByIds(context.tenantId, rows.map((r) => r.ci_id))).map((c) => [c.id, c.displayName]));
        const ranked: RankedCi[] = rows.map((r) => ({ ciId: r.ci_id, name: names.get(r.ci_id) ?? r.ci_id, value: r.v }));
        const summary: Summary = { kind: 'measurement', metric: step.metric, type: step.type, aggregate: step.aggregate, value: ranked[0]?.value ?? null, unit, count, asOf, ranked, filters: filterTerms };
        return {
          results: [result(step, 'clickhouse', sql, { ...params, topN: step.topN }, ranked.map((r) => ({ ci: r.name, value: r.value })), elapsed(), summary, ranked.map((r) => r.ciId)), ...noteResults],
          clarification: null,
        };
      }

      const sql = 'SELECT count() AS count, sum(v) AS sum, min(v) AS min, max(v) AS max, toUnixTimestamp64Milli(max(t)) AS ts_ms FROM (' + latest + ')';
      const parts = (await inBatches(ids, (binding) => this.clickhouse.query<AggregateRow>('assistant_aggregate', sql, { ...base, ...binding }))).flat();
      const total = combine(parts);
      const value = total.count === 0 ? null : step.aggregate === 'sum' ? total.sum : total.sum / total.count;
      // A named CI has one latest sample: the ranking form names it so the answer says which CI the figure is for.
      const named = scoped.scope.named;
      const ranked: RankedCi[] = named !== null && value !== null ? [{ ciId: named.id, name: named.displayName, value }] : [];
      const summary: Summary = { kind: 'measurement', metric: step.metric, type: step.type, aggregate: step.aggregate === 'sum' ? 'sum' : 'avg', value, unit, count: total.count, asOf: total.asOf, ranked, filters: filterTerms };
      const evidence = total.count === 0 ? [] : [{ count: total.count, avg: total.sum / total.count, sum: total.sum, min: total.min, max: total.max }];
      return {
        results: [result(step, 'clickhouse', sql, params, evidence, elapsed(), summary, named === null ? [] : [named.id]), ...noteResults],
        clarification: null,
      };
    } catch (err) {
      return { results: [failed(step, 'clickhouse', 'metrics.latest', paramsOf([step.metric, step.type]), elapsed(), err instanceof Error ? err.message : String(err))], clarification: null };
    }
  }

  /**
   * ADR-084 — power of containers (racks, rows, rooms, buildings, sites): the PDUs inside each are found by walking
   * `located_in` down the facility tree (never through the hosts racks hold), their latest samples are read in
   * batches and summed per container. A named container answers with its sum; a type ranks its containers.
   */
  private async power(
    step: Params,
    context: SkillContext,
    containerIds: string[] | null,
    named: CiRecord | null,
    type: CiType,
    elapsed: () => number,
  ): Promise<SkillOutcome> {
    const walkTypes: string[] = [...SITE_FACILITY_CI_TYPES, 'pdu'];
    const roots = containerIds === null ? Prisma.sql`c.type::text = ${type}` : Prisma.sql`c.id = ANY(${containerIds}::uuid[])`;
    const tree = Prisma.sql`
      WITH RECURSIVE tree(container, ci, depth) AS (
        SELECT c.id, c.id, 0 FROM cis c WHERE c."tenantId" = ${context.tenantId}::uuid AND c."validTo" IS NULL AND ${roots}
        UNION ALL
        SELECT tree.container, k.id, tree.depth + 1 FROM tree
        JOIN relationships r ON r."toCiId" = tree.ci AND r."tenantId" = ${context.tenantId}::uuid AND r.type = 'located_in' AND r."validTo" IS NULL
        JOIN cis k ON k.id = r."fromCiId" AND k."validTo" IS NULL AND k.type::text = ANY(${walkTypes}::text[])
        WHERE tree.depth < ${walkTypes.length}
      )
      SELECT DISTINCT t.container::text AS container, t.ci::text AS pdu FROM tree t JOIN cis p ON p.id = t.ci AND p.type = 'pdu'`;
    const pairs = await this.prisma.client.$queryRaw<Array<{ container: string; pdu: string }>>(tree);
    const pduIds = [...new Set(pairs.map((p) => p.pdu))];
    const sql =
      'SELECT ci_id, argMax(value, ts) AS v, toUnixTimestamp64Milli(max(ts)) AS ts_ms FROM ' +
      this.clickhouse.database +
      '.metrics_latest WHERE tenant_id = {tenantId:UUID} AND metric = {metric:String} AND ci_id IN ({ids:Array(UUID)}) GROUP BY ci_id';
    const base: QueryParams = { tenantId: context.tenantId, metric: step.metric };
    const samples = pduIds.length === 0 ? [] : (await inBatches(pduIds, (binding) => this.clickhouse.query<{ ci_id: string; v: number; ts_ms: string | number }>('assistant_power', sql, { ...base, ...binding }))).flat();
    const watts = new Map(samples.map((r) => [r.ci_id, r.v]));
    const asOf = latestTs(samples.map((r) => r.ts_ms));
    const sums = new Map<string, { value: number; sampled: number; pdus: number }>();
    for (const { container, pdu } of pairs) {
      const sum = sums.get(container) ?? { value: 0, sampled: 0, pdus: 0 };
      sum.pdus += 1;
      const v = watts.get(pdu);
      if (v !== undefined) {
        sum.value += v;
        sum.sampled += 1;
      }
      sums.set(container, sum);
    }
    const unit = MEASUREMENTS[step.metric].unit;
    const evidence = { ...base, containerType: type, containers: containerIds?.length ?? null, pdus: pduIds.length };
    const query = tree.sql + '\n' + sql;
    if (named !== null) {
      const sum = sums.get(named.id) ?? { value: 0, sampled: 0, pdus: 0 };
      const summary: Summary = { kind: 'power', metric: step.metric, type, ci: { ciId: named.id, name: named.displayName }, value: sum.sampled === 0 ? null : sum.value, sampled: sum.sampled, pdus: sum.pdus, ranked: [], aggregate: 'sum', asOf, unit };
      return { results: [result(step, 'clickhouse', query, evidence, [{ ci: named.displayName, watts: sum.value, sampled: sum.sampled, pdus: sum.pdus }], elapsed(), summary, [named.id])], clarification: null };
    }
    const measured = [...sums.entries()].filter(([, s]) => s.sampled > 0);
    const ascending = step.aggregate === 'min';
    measured.sort((a, b) => (ascending ? a[1].value - b[1].value : b[1].value - a[1].value));
    const top = measured.slice(0, step.topN);
    const names = new Map((await this.cis.findByIds(context.tenantId, top.map(([id]) => id))).map((c) => [c.id, c.displayName]));
    const ranked: RankedCi[] = top.map(([id, s]) => ({ ciId: id, name: names.get(id) ?? id, value: s.value }));
    const total = measured.reduce((n, [, s]) => n + s.value, 0);
    const value =
      measured.length === 0
        ? null
        : step.aggregate === 'sum'
          ? total
          : step.aggregate === 'max' || step.aggregate === 'min'
            ? (ranked[0]?.value ?? null)
            : total / measured.length;
    const aggregate = step.aggregate === 'sum' || step.aggregate === 'max' || step.aggregate === 'min' ? step.aggregate : 'avg';
    const summary: Summary = { kind: 'power', metric: step.metric, type, ci: null, value, sampled: measured.reduce((n, [, s]) => n + s.sampled, 0), pdus: pduIds.length, ranked, aggregate, asOf, unit };
    return { results: [result(step, 'clickhouse', query, evidence, ranked.map((r) => ({ ci: r.name, watts: r.value })), elapsed(), summary, ranked.map((r) => r.ciId))], clarification: null };
  }

  /** The measurement over a rolling window, averaged into buckets; the window ends `offsetHours` ago. */
  async series(step: SeriesParams, context: SkillContext): Promise<SkillOutcome> {
    const elapsed = startTimer();
    const db = this.clickhouse.database;
    try {
      const scoped = await this.scopeOf(step, context);
      if (scoped.scope === null) return { results: [], clarification: scoped.clarification };
      const { ids, named, notes } = scoped.scope;
      const now = Date.now();
      const to = new Date(now - step.offsetHours * TIME.msPerHour);
      const from = new Date(to.getTime() - step.hours * TIME.msPerHour);
      const bucketSeconds = Math.max(TIME.secondsPerMinute, Math.round((step.hours * TIME.msPerHour) / TIME.msPerSecond / ASSISTANT.seriesBuckets));
      const idClause = ids === null ? '' : ' AND ci_id IN ({ids:Array(UUID)})';
      // Parameters bind as strings for DateTime64: cast in SQL (packages/db ClickHouse notes).
      const sql =
        'SELECT toUnixTimestamp64Milli(toDateTime64(toStartOfInterval(ts, INTERVAL {bucket:UInt32} second), 3)) AS bucket_ms, sum(value) AS sum, min(value) AS min, max(value) AS max, count() AS samples, uniqExact(ci_id) AS cis FROM ' +
        db +
        '.metrics WHERE tenant_id = {tenantId:UUID} AND metric = {metric:String} AND ts >= toDateTime64({from:String}, 3) AND ts < toDateTime64({to:String}, 3)' +
        idClause +
        ' GROUP BY bucket_ms ORDER BY bucket_ms';
      const base: QueryParams = {
        tenantId: context.tenantId,
        metric: step.metric,
        from: from.toISOString().replace('T', ' ').replace('Z', ''),
        to: to.toISOString().replace('T', ' ').replace('Z', ''),
        bucket: bucketSeconds,
        hours: step.hours,
        offsetHours: step.offsetHours,
      };
      const params = evidenceParams(base, ids);
      const rows = mergeBuckets((await inBatches(ids, (binding) => this.clickhouse.query<BucketRow>('assistant_series', sql, { ...base, ...binding }))).flat());
      const samples = rows.reduce((n, r) => n + r.samples, 0);
      const weighted = rows.reduce((n, r) => n + r.sum, 0);
      const first = bucketAvg(rows[0]);
      const last = bucketAvg(rows.at(-1));
      const trendPercent =
        first === null || last === null || first === 0 ? null : ((last - first) / Math.abs(first)) * BSM.percentScale;
      const summary: Summary = {
        kind: 'series',
        metric: step.metric,
        type: step.type,
        ci: named === null ? null : { ciId: named.id, name: named.displayName },
        count: rows.length === 0 ? 0 : Math.max(...rows.map((r) => r.cis)),
        samples,
        from: from.toISOString(),
        to: to.toISOString(),
        hours: step.hours,
        avg: samples === 0 ? null : weighted / samples,
        min: rows.length === 0 ? null : Math.min(...rows.map((r) => r.min)),
        max: rows.length === 0 ? null : Math.max(...rows.map((r) => r.max)),
        first,
        last,
        trendPercent,
        unit: MEASUREMENTS[step.metric].unit,
      };
      const evidenceRows = rows.map((r) => ({ at: new Date(r.at).toISOString(), avg: bucketAvg(r), min: r.min, max: r.max, samples: r.samples }));
      return {
        results: [
          result(step, 'clickhouse', sql, params, evidenceRows, elapsed(), summary, named === null ? [] : [named.id]),
          ...notes.map((n) => result(step, 'catalogue', 'resolveFilters', { filters: step.filters }, [], 0, n)),
        ],
        clarification: null,
      };
    } catch (err) {
      return { results: [failed(step, 'clickhouse', 'metrics.series', paramsOf([step.metric, step.type, step.hours]), elapsed(), err instanceof Error ? err.message : String(err))], clarification: null };
    }
  }
}

function tsOf(ms: string | number | null | undefined): string | null {
  if (ms === null || ms === undefined) return null;
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : null;
}

function latestTs(values: Array<string | number | null | undefined>): string | null {
  const ms = values.map((v) => Number(v ?? 0)).filter((n) => Number.isFinite(n) && n > 0);
  return ms.length === 0 ? null : tsOf(Math.max(...ms));
}

/**
 * Runs `read` once per batch of ids, or once with no id binding when the step is not scoped. A bounded number of
 * batches run at a time and the results come back in batch order; an empty scope reads nothing.
 */
export async function inBatches<T>(ids: string[] | null, read: (binding: QueryParams) => Promise<T>): Promise<T[]> {
  if (ids === null) return [await read({})];
  const batches: string[][] = [];
  for (let i = 0; i < ids.length; i += ASSISTANT.clickhouseIdBatch) batches.push(ids.slice(i, i + ASSISTANT.clickhouseIdBatch));
  const out: T[] = [];
  for (let i = 0; i < batches.length; i += ASSISTANT.clickhouseBatchConcurrency) {
    const wave = batches.slice(i, i + ASSISTANT.clickhouseBatchConcurrency);
    out.push(...(await Promise.all(wave.map((batch) => read({ ids: batch })))));
  }
  return out;
}

/** The evidence says how many CIs the read covered, not every id: a scope can hold tens of thousands. */
function evidenceParams(base: QueryParams, ids: string[] | null): Record<string, unknown> {
  return ids === null ? { ...base } : { ...base, cis: ids.length };
}

function combine(parts: AggregateRow[]): { count: number; sum: number; min: number | null; max: number | null; asOf: string | null } {
  let count = 0;
  let sum = 0;
  let min: number | null = null;
  let max: number | null = null;
  for (const p of parts) {
    const n = Number(p.count);
    if (n === 0) continue;
    count += n;
    sum += p.sum ?? 0;
    if (p.min !== null) min = min === null ? p.min : Math.min(min, p.min);
    if (p.max !== null) max = max === null ? p.max : Math.max(max, p.max);
  }
  return { count, sum, min, max, asOf: latestTs(parts.map((p) => p.ts_ms)) };
}

/** Buckets of disjoint id batches add up: sums, samples and CIs add, the extremes are the batches' extremes. */
function mergeBuckets(rows: BucketRow[]): Bucket[] {
  const byTime = new Map<number, Bucket>();
  for (const r of rows) {
    const at = Number(r.bucket_ms);
    const seen = byTime.get(at);
    if (seen === undefined) {
      byTime.set(at, { at, sum: r.sum, min: r.min, max: r.max, samples: Number(r.samples), cis: Number(r.cis) });
      continue;
    }
    seen.sum += r.sum;
    seen.min = Math.min(seen.min, r.min);
    seen.max = Math.max(seen.max, r.max);
    seen.samples += Number(r.samples);
    seen.cis += Number(r.cis);
  }
  return [...byTime.values()].sort((a, b) => a.at - b.at);
}

function bucketAvg(bucket: Bucket | undefined): number | null {
  return bucket === undefined || bucket.samples === 0 ? null : bucket.sum / bucket.samples;
}

/** Keeps the ranking size within the catalogue's bound whatever the question asked for. */
export function boundedTopN(n: number): number {
  return Math.max(1, Math.min(n, ASSISTANT.skillRowLimit));
}
