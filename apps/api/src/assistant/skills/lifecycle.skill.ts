// REQ-AI-007 REQ-CMDB-023 REQ-CMDB-025 (ADR-084) — `lifecycle.support`: end of life and end of support, read where the
// Lifecycle screen reads them (LifecycleService, ADR-039):
// - releases: the operating systems, hypervisors and network operating systems the CIs run, matched against the
//   lifecycle catalogue (`lifecycle_entries`), with how many CIs run each and when support ends;
// - hardware: the asset register's end-of-support dates by model.
// A named CI answers with its own release (for a host, the operating systems installed on it) and its own asset's date.
// Counts are of CIs; a release with no catalogue date is "unknown", never "supported".
import { Inject, Injectable } from '@nestjs/common';
import { LIFECYCLE } from '@openmap/constants';
import type { LifecycleLine, SkillParams, Summary } from '@openmap/assistant';
import {
  daysToEndOfSupport,
  endOfLifeSchema,
  lifecycleState,
  type LifecycleKind,
  type LifecycleState,
  type RelationshipType,
} from '@openmap/contracts';
import { CI_REPOSITORY, type CiRepository } from '../../ci/ci.repository.js';
import type { CiRecord } from '../../ci/ci.types.js';
import { PrismaService } from '../../db/prisma.service.js';
import { LifecycleService, type HardwareRowView, type ReleaseRowView } from '../../lifecycle/lifecycle.service.js';
import { EntityResolver } from '../entity.resolver.js';
import { failure, resolveNames, result, startTimer, type SkillContext, type SkillOutcome } from './skill.js';

type LifecycleParams = Extract<SkillParams, { skill: 'lifecycle.support' }>;
type LifecycleSummary = Extract<Summary, { kind: 'lifecycle' }>;

/** An operating system is `installed_on` the host it runs on. */
const INSTALLED_ON: RelationshipType = 'installed_on';
const EMPTY_COUNTS: Record<LifecycleState, number> = { supported: 0, ending: 0, ended: 0, unknown: 0 };

function releaseLine(r: ReleaseRowView): LifecycleLine {
  return {
    label: r.label,
    count: r.count,
    state: r.state,
    endOfSupport: r.entry?.endOfSupport ?? null,
    daysLeft: r.daysLeft,
  };
}

function hardwareLabel(manufacturer: string | null, model: string | null, fallback: string): string {
  const label = [manufacturer, model].filter((v): v is string => v !== null && v.trim() !== '').join(' ');
  return label === '' ? fallback : label;
}

function hardwareLine(r: HardwareRowView): LifecycleLine {
  return {
    label: hardwareLabel(r.manufacturer, r.model, r.ciType),
    count: r.count,
    state: r.state,
    endOfSupport: r.endOfSupport,
    daysLeft: r.daysLeft,
  };
}

@Injectable()
export class LifecycleSkill {
  constructor(
    private readonly lifecycle: LifecycleService,
    private readonly prisma: PrismaService,
    private readonly resolver: EntityResolver,
    @Inject(CI_REPOSITORY) private readonly cis: CiRepository,
  ) {}

  async run(step: LifecycleParams, context: SkillContext, now: Date = new Date()): Promise<SkillOutcome> {
    const elapsed = startTimer();
    const query = 'LifecycleService.releases(kind, state) + LifecycleService.hardware(state) over lifecycle_entries and asset_records';
    const params: Record<string, unknown> = { kinds: step.kinds, types: step.types, state: step.state, hardware: step.hardware };
    try {
      if (step.names.length > 0) {
        const named = await resolveNames(this.resolver, context, step.names);
        if (named.cis === null) return { results: [], clarification: named.clarification };
        return { results: await Promise.all(named.cis.map((ci) => this.named(step, ci, now, elapsed))), clarification: null };
      }
      // Releases are asked about by a release kind, or by naming no type at all; "which PDUs" is hardware only.
      const withReleases = step.kinds.length > 0 || step.types.length === 0;
      const kinds: Array<LifecycleKind | null> = step.kinds.length === 0 ? [null] : step.kinds;
      const pages = withReleases
        ? await Promise.all(kinds.map((kind) => this.lifecycle.releases(context.tenantId, { kind, state: null, text: null }, now)))
        : [];
      const counts = { ...EMPTY_COUNTS };
      for (const page of pages)
        for (const state of Object.keys(counts) as LifecycleState[]) counts[state] += page[state];
      const releases = pages
        .flatMap((p) => p.rows)
        .filter((r) => r.state === 'ended' || r.state === 'ending')
        .map(releaseLine);
      const hardwareRows = step.hardware
        ? (await this.lifecycle.hardware(context.tenantId, null, null, now)).filter(
            (r) => step.types.length === 0 || step.types.includes(r.ciType as CiRecord['type']),
          )
        : [];
      const summary: LifecycleSummary = {
        kind: 'lifecycle',
        ci: null,
        state: step.state,
        counts,
        releases,
        hardware: hardwareRows.filter((r) => r.endOfSupport !== null).map(hardwareLine),
        hardwareAssets: hardwareRows.reduce((n, r) => n + r.count, 0),
        hardwareDated: hardwareRows.reduce((n, r) => n + r.dated, 0),
        endingDays: LIFECYCLE.endingDays,
      };
      const rows = [
        ...releases.map((l) => ({ kind: 'release', ...l })),
        ...summary.hardware.map((l) => ({ kind: 'hardware', ...l })),
      ];
      return { results: [result(step, 'postgres', query, params, rows, elapsed(), summary)], clarification: null };
    } catch (err) {
      return failure(step, 'postgres', query, params, elapsed(), err);
    }
  }

  /** One CI: the releases it runs (itself, or the operating systems installed on it) and its own asset's end of support. */
  private async named(step: LifecycleParams, ci: CiRecord, now: Date, elapsed: () => number) {
    const installed = await this.cis.relationshipsOfMany(ci.tenantId, [ci.id], [INSTALLED_ON], 'upstream');
    const ids = new Set([ci.id, ...installed.map((r) => r.fromCiId)]);
    const page = await this.lifecycle.releases(ci.tenantId, { kind: null, state: null, text: null }, now);
    const releases = page.rows
      .filter((r) => r.ciIds.some((id) => ids.has(id)))
      .map((r) => ({ ...releaseLine(r), count: r.ciIds.filter((id) => ids.has(id)).length }));
    const asset = await this.prisma.client.assetRecord.findFirst({
      where: { tenantId: ci.tenantId, ciId: ci.id },
      select: { manufacturer: true, model: true, endOfLife: true },
    });
    const eol = asset === null ? null : endOfLifeSchema.safeParse(asset.endOfLife);
    const hardware: LifecycleLine[] = [];
    if (asset !== null && eol !== null && eol.success && eol.data.endOfSupport !== null) {
      const entry = { endOfSupport: eol.data.endOfSupport, supportEnded: false };
      hardware.push({
        label: hardwareLabel(asset.manufacturer, asset.model, ci.type),
        count: 1,
        state: lifecycleState(entry, now, LIFECYCLE.endingDays),
        endOfSupport: eol.data.endOfSupport,
        daysLeft: daysToEndOfSupport(entry, now),
      });
    }
    const summary: LifecycleSummary = {
      kind: 'lifecycle',
      ci: { ciId: ci.id, name: ci.displayName },
      state: step.state,
      counts: { ...EMPTY_COUNTS },
      releases,
      hardware,
      hardwareAssets: asset === null ? 0 : 1,
      hardwareDated: hardware.length,
      endingDays: LIFECYCLE.endingDays,
    };
    const rows = [...releases.map((l) => ({ kind: 'release', ...l })), ...hardware.map((l) => ({ kind: 'hardware', ...l }))];
    return result(
      step,
      'postgres',
      'LifecycleService.releases over the CI and the operating systems installed_on it; asset_records.endOfLife',
      { ciId: ci.id, related: [...ids] },
      rows,
      elapsed(),
      summary,
      [ci.id],
    );
  }
}
