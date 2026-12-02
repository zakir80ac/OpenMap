// REQ-AI-007 REQ-CMDB-024 (ADR-084) — `assets.warranty`: warranty cover from the asset register (`asset_records.warranty`,
// the same rows the Assets screen and the warranty_expiring report read).
// - No name: how many assets carry a warranty, how many have expired and how many end within the horizon the question
//   names (ASSETS.defaultWarrantyHorizonDays otherwise), the nearest endings (or the latest expiries when the question
//   asks about expired ones), and how many hardware assets carry none. A type narrows to its assets.
// - A name: that CI's warranty, or that none is recorded.
// Subscription types (software, SaaS, cloud) carry a subscription instead and are never counted as uncovered.
import { Injectable } from '@nestjs/common';
import { TIME } from '@openmap/constants';
import type { SkillParams, Summary, WarrantyLine } from '@openmap/assistant';
import { SUBSCRIPTION_CI_TYPES, warrantySchema } from '@openmap/contracts';
import { Prisma } from '@openmap/db';
import type { CiRecord } from '../../ci/ci.types.js';
import { PrismaService } from '../../db/prisma.service.js';
import { EntityResolver } from '../entity.resolver.js';
import { daysUntil, failure, resolveNames, result, startTimer, type SkillContext, type SkillOutcome } from './skill.js';

type WarrantyParams = Extract<SkillParams, { skill: 'assets.warranty' }>;
type WarrantySummary = Extract<Summary, { kind: 'warranty' }>;

interface CountRow {
  covered: number;
  expired: number;
  expiring: number;
  uncovered: number;
}

interface LineRow {
  ciId: string | null;
  name: string;
  provider: string | null;
  level: string | null;
  endsAt: string;
}

function isoDay(d: Date): string {
  return d.toISOString().slice(0, TIME.isoDateLength);
}

@Injectable()
export class WarrantySkill {
  constructor(
    private readonly prisma: PrismaService,
    private readonly resolver: EntityResolver,
  ) {}

  async run(step: WarrantyParams, context: SkillContext, now: Date = new Date()): Promise<SkillOutcome> {
    const elapsed = startTimer();
    const today = isoDay(now);
    const horizon = isoDay(new Date(now.getTime() + step.days * TIME.msPerDay));
    const params: Record<string, unknown> = { today, horizon, days: step.days, type: step.type, state: step.state };
    const scope = step.type === null ? Prisma.empty : Prisma.sql`AND a."ciType"::text = ${step.type}`;
    const counts = Prisma.sql`
      SELECT count(*) FILTER (WHERE a.warranty IS NOT NULL)::int AS covered,
             count(*) FILTER (WHERE (a.warranty->>'endsAt')::date < ${today}::date)::int AS expired,
             count(*) FILTER (WHERE (a.warranty->>'endsAt')::date BETWEEN ${today}::date AND ${horizon}::date)::int AS expiring,
             count(*) FILTER (WHERE a.warranty IS NULL AND (a."ciType" IS NULL OR NOT a."ciType"::text = ANY(${[...SUBSCRIPTION_CI_TYPES]}::text[])))::int AS uncovered
      FROM asset_records a WHERE a."tenantId" = ${context.tenantId}::uuid ${scope}`;
    const expired = step.state === 'expired';
    const window = expired
      ? Prisma.sql`(a.warranty->>'endsAt')::date < ${today}::date ORDER BY (a.warranty->>'endsAt')::date DESC`
      : Prisma.sql`(a.warranty->>'endsAt')::date BETWEEN ${today}::date AND ${horizon}::date ORDER BY (a.warranty->>'endsAt')::date`;
    const lines = Prisma.sql`
      SELECT a."ciId"::text AS "ciId", coalesce(c."displayName", a."assetTag") AS name, a.warranty->>'provider' AS provider,
             a.warranty->>'level' AS level, a.warranty->>'endsAt' AS "endsAt"
      FROM asset_records a LEFT JOIN cis c ON c.id = a."ciId"
      WHERE a."tenantId" = ${context.tenantId}::uuid AND a.warranty->>'endsAt' IS NOT NULL ${scope} AND ${window}, a."assetTag"
      LIMIT ${step.topN}`;
    try {
      if (step.names.length > 0) return await this.named(step, context, now, elapsed);
      const [totals, rows] = await Promise.all([
        this.prisma.client.$queryRaw<CountRow[]>(counts),
        this.prisma.client.$queryRaw<LineRow[]>(lines),
      ]);
      const total = totals[0] ?? { covered: 0, expired: 0, expiring: 0, uncovered: 0 };
      const summary: WarrantySummary = {
        kind: 'warranty',
        state: step.state,
        days: step.days,
        type: step.type,
        covered: total.covered,
        expired: total.expired,
        expiring: total.expiring,
        uncovered: total.uncovered,
        lines: rows.map((r) => ({ ...r, daysLeft: daysUntil(r.endsAt, now) })),
        named: false,
      };
      return {
        results: [
          result(step, 'postgres', counts.sql + '\n' + lines.sql, params, summary.lines.map((l) => ({ ...l })), elapsed(), summary, summary.lines.flatMap((l) => (l.ciId === null ? [] : [l.ciId]))),
        ],
        clarification: null,
      };
    } catch (err) {
      return failure(step, 'postgres', counts.sql, params, elapsed(), err);
    }
  }

  /** Each named CI's warranty, or the statement that none is recorded. */
  private async named(step: WarrantyParams, context: SkillContext, now: Date, elapsed: () => number): Promise<SkillOutcome> {
    // "The warranty of ahv-01" when a host and its hypervisor share the name: the one the register covers is meant.
    const covered = async (cis: CiRecord[]): Promise<CiRecord[]> => {
      const rows = await this.prisma.client.assetRecord.findMany({
        where: { tenantId: context.tenantId, ciId: { in: cis.map((c) => c.id) }, NOT: { warranty: { equals: Prisma.DbNull } } },
        select: { ciId: true },
      });
      const ids = new Set(rows.map((r) => r.ciId));
      return cis.filter((c) => ids.has(c.id));
    };
    const named = await resolveNames(this.resolver, context, step.names, context.types, covered);
    if (named.cis === null) return { results: [], clarification: named.clarification };
    const ids = named.cis.map((c) => c.id);
    const assets = await this.prisma.client.assetRecord.findMany({
      where: { tenantId: context.tenantId, ciId: { in: ids } },
      select: { ciId: true, warranty: true },
    });
    const byCi = new Map(assets.map((a) => [a.ciId, a.warranty]));
    const lines: WarrantyLine[] = named.cis.map((ci) => {
      const parsed = warrantySchema.safeParse(byCi.get(ci.id));
      if (!parsed.success) return { ciId: ci.id, name: ci.displayName, provider: null, level: null, endsAt: null, daysLeft: null };
      const w = parsed.data;
      return { ciId: ci.id, name: ci.displayName, provider: w.provider, level: w.level, endsAt: w.endsAt, daysLeft: daysUntil(w.endsAt, now) };
    });
    const summary: WarrantySummary = {
      kind: 'warranty',
      state: step.state,
      days: step.days,
      type: step.type,
      covered: lines.filter((l) => l.endsAt !== null).length,
      expired: lines.filter((l) => l.daysLeft !== null && l.daysLeft < 0).length,
      expiring: lines.filter((l) => l.daysLeft !== null && l.daysLeft >= 0 && l.daysLeft <= step.days).length,
      uncovered: lines.filter((l) => l.endsAt === null).length,
      lines,
      named: true,
    };
    return {
      results: [result(step, 'postgres', 'asset_records.warranty WHERE "ciId" = ANY($ids)', { ids }, lines.map((l) => ({ ...l })), elapsed(), summary, ids)],
      clarification: null,
    };
  }
}
