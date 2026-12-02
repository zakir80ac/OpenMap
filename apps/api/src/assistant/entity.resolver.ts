// REQ-AI-007 (ADR-028, ADR-082) — names in a question become CIs: an exact match on name, display name or code wins;
// several exact matches are a clarification, not a guess; no exact match falls back to the text search so the
// assistant can offer the closest items instead of answering about nothing. A name the question does not mark (quotes,
// a code-like token) is found by looking up its word runs among the tenant's CI names (namesIn): "availability of
// Mobile Banking last month" is about the service Mobile Banking.
//
// Exact matches use the (tenantId, lower(name)) and (tenantId, lower(displayName)) indexes of migration 0056.
import { Inject, Injectable } from '@nestjs/common';
import { ASSISTANT } from '@openmap/constants';
import type { CiType } from '@openmap/contracts';
import { Prisma } from '@openmap/db';
import { CI_REPOSITORY, type CiRepository } from '../ci/ci.repository.js';
import type { CiRecord } from '../ci/ci.types.js';
import { PrismaService } from '../db/prisma.service.js';

const WHITESPACE = new RegExp('\\s+');
/** Characters LIKE treats as wildcards or escapes, escaped in a prefix taken from what the person typed. */
const LIKE_SPECIAL = new RegExp('[%_\\\\]', 'g');
/** Punctuation around a word ("Banking?", "(Mobile"), not inside it (an address prefix's slash, "db-ryd-01"). */
const EDGE_PUNCTUATION = new RegExp('^[\\p{P}\\p{S}]+|[\\p{P}\\p{S}]+$', 'gu');

export interface NameResolution {
  name: string;
  /** Exact matches (case-insensitive) on name, display name or code. */
  exact: CiRecord[];
  /** Closest items by text search when nothing matched exactly. */
  close: CiRecord[];
}

@Injectable()
export class EntityResolver {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CI_REPOSITORY) private readonly cis: CiRepository,
  ) {}

  async resolve(tenantId: string, name: string, types: readonly CiType[] = []): Promise<NameResolution> {
    const lower = name.toLowerCase();
    const typeFilter = types.length > 0 ? Prisma.sql`AND "type"::text = ANY(${[...types]}::text[])` : Prisma.empty;
    const rows = await this.prisma.client.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "cis"
      WHERE "tenantId" = ${tenantId}::uuid AND "validTo" IS NULL ${typeFilter}
        AND (lower("name") = ${lower} OR lower("displayName") = ${lower} OR "code" = ${name.toUpperCase()})
      LIMIT ${ASSISTANT.clarificationChoices + 1}`;
    const exact = await this.cis.findByIds(
      tenantId,
      rows.map((r) => r.id),
    );
    if (exact.length > 0) return { name, exact, close: [] };
    let close = await this.cis.search(tenantId, name, [], ASSISTANT.clarificationChoices);
    // A typo in a code-like name ("db-ryd-ora-cbs-1" for "db-ryd-ora-cbs-01") finds nothing by text: offer the items
    // that share its name up to its last separator.
    if (close.length === 0) close = await this.byPrefix(tenantId, lower, types);
    return {
      name,
      exact: [],
      close: types.length === 0 ? close : close.filter((c) => types.includes(c.type)),
    };
  }

  /**
   * The CI names the question mentions without marking them: word runs of NAME_RUN_MIN to NAME_RUN_MAX words that
   * equal a current CI's name or display name, longest first and never overlapping. One word alone is left to the
   * classifier, which takes it only when it looks like a code: an ordinary word ("open", "down") is too often a name.
   */
  async namesIn(tenantId: string, question: string): Promise<string[]> {
    const words = question
      .split(WHITESPACE)
      .map((w) => w.replace(EDGE_PUNCTUATION, ''))
      .filter((w) => w.length > 0);
    const runs: Array<{ text: string; start: number; end: number }> = [];
    for (let size: number = ASSISTANT.nameRunMaxWords; size >= ASSISTANT.nameRunMinWords; size--)
      for (let start = 0; start + size <= words.length; start++)
        runs.push({ text: words.slice(start, start + size).join(' '), start, end: start + size });
    if (runs.length === 0) return [];
    const candidates = [...new Set(runs.map((r) => r.text.toLowerCase()))];
    const rows = await this.prisma.client.$queryRaw<Array<{ name: string; displayName: string }>>`
      SELECT "name", "displayName" FROM "cis"
      WHERE "tenantId" = ${tenantId}::uuid AND "validTo" IS NULL
        AND (lower("name") = ANY(${candidates}::text[]) OR lower("displayName") = ANY(${candidates}::text[]))
      LIMIT ${ASSISTANT.nameRunMatches}`;
    const known = new Set(rows.flatMap((r) => [r.name.toLowerCase(), r.displayName.toLowerCase()]));
    const taken = new Set<number>();
    const found: string[] = [];
    for (const run of runs) {
      if (!known.has(run.text.toLowerCase())) continue;
      const span = Array.from({ length: run.end - run.start }, (_, i) => run.start + i);
      if (span.some((i) => taken.has(i))) continue;
      for (const i of span) taken.add(i);
      found.push(run.text);
    }
    return found;
  }

  private async byPrefix(tenantId: string, lower: string, types: readonly CiType[]): Promise<CiRecord[]> {
    const cut = Math.max(lower.lastIndexOf('-'), lower.lastIndexOf('_'), lower.lastIndexOf('.'));
    if (cut < ASSISTANT.namePrefixMinLength) return [];
    const prefix = lower.slice(0, cut + 1).replace(LIKE_SPECIAL, '\\$&') + '%';
    const typeFilter = types.length > 0 ? Prisma.sql`AND "type"::text = ANY(${[...types]}::text[])` : Prisma.empty;
    const rows = await this.prisma.client.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "cis"
      WHERE "tenantId" = ${tenantId}::uuid AND "validTo" IS NULL ${typeFilter}
        AND (lower("name") LIKE ${prefix} OR lower("displayName") LIKE ${prefix})
      ORDER BY "name" LIMIT ${ASSISTANT.clarificationChoices}`;
    return this.cis.findByIds(
      tenantId,
      rows.map((r) => r.id),
    );
  }

  /** Every name resolved; a name with exactly one match is settled, the others need the person. */
  async resolveAll(
    tenantId: string,
    names: readonly string[],
    types: readonly CiType[] = [],
  ): Promise<NameResolution[]> {
    return Promise.all(names.map((n) => this.resolve(tenantId, n, types)));
  }
}
