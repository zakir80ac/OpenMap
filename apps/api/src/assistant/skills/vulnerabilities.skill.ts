// REQ-AI-007 REQ-SEC-008 (ADR-084) — `security.vulnerabilities`: CVEs as the Vulnerabilities screen summarises them
// (SoftwareService: software → affected_by → vulnerability, hosts through the software installed on them), counted in
// Postgres (vulnerabilityCounts) so a scale-1 estate answers in about a second.
// - No name: how many CVEs there are by severity and how many are known to be exploited, then the worst first (CVSS,
//   severity, affected hosts), narrowed to the severity or the exploited ones when the question asks.
// - A CVE id ("CVE-2026-1486"): that CVE, the software and hosts it affects and the business services it reaches
//   through the impact closure of those hosts (the screen's own blast radius, bounded the same way).
// - Another name: the CVEs affecting that CI (a host or VM running affected software, or the software itself).
import { Injectable } from '@nestjs/common';
import { CVE_ID, normalise, type SkillParams, type Summary, type VulnerabilityLine } from '@openmap/assistant';
import { SoftwareService } from '../../software/software.service.js';
import type { VulnerabilitySummaryView } from '../../software/software.types.js';
import { EntityResolver } from '../entity.resolver.js';
import { failure, resolveNames, result, startTimer, type SkillContext, type SkillOutcome } from './skill.js';

type VulnerabilityParams = Extract<SkillParams, { skill: 'security.vulnerabilities' }>;
type VulnerabilitiesSummary = Extract<Summary, { kind: 'vulnerabilities' }>;
type CveSummary = Extract<Summary, { kind: 'cve' }>;

/** Severities in the order an answer lists them; anything else counts as unrated. */
const SEVERITY_ORDER: readonly string[] = ['critical', 'high', 'medium', 'low', 'unknown'];
const QUERY = 'SoftwareService.vulnerabilityCounts: vulnerability CIs, software affected_by them, hosts it is installed_on';

function line(v: VulnerabilitySummaryView): VulnerabilityLine {
  return {
    ciId: v.ci.id,
    cveId: v.cveId,
    severity: v.severity,
    cvss: v.cvss,
    exploited: v.exploited || v.cisaKev,
    hosts: v.affectedHosts,
  };
}

function bySeverity(list: readonly VulnerabilitySummaryView[]): Array<{ severity: string; count: number }> {
  const counts = new Map<string, number>();
  for (const v of list) {
    const severity = SEVERITY_ORDER.includes(v.severity) ? v.severity : 'unknown';
    counts.set(severity, (counts.get(severity) ?? 0) + 1);
  }
  return SEVERITY_ORDER.filter((s) => counts.has(s)).map((severity) => ({ severity, count: counts.get(severity) ?? 0 }));
}

@Injectable()
export class VulnerabilitiesSkill {
  constructor(
    private readonly software: SoftwareService,
    private readonly resolver: EntityResolver,
  ) {}

  async run(step: VulnerabilityParams, context: SkillContext): Promise<SkillOutcome> {
    const elapsed = startTimer();
    const params: Record<string, unknown> = { severity: step.severity, exploited: step.exploited, names: step.names };
    try {
      const cve = step.names.find((n) => CVE_ID.test(normalise(n)));
      if (cve !== undefined) return await this.cve(step, context, cve.toUpperCase(), elapsed);
      if (step.names.length > 0) return await this.affecting(step, context, elapsed);
      const all = (await this.software.vulnerabilityCounts(context.tenantId)).filter((v) => !step.exploited || v.exploited || v.cisaKev);
      const matching = step.severity === null ? all : all.filter((v) => v.severity === step.severity);
      const summary: VulnerabilitiesSummary = {
        kind: 'vulnerabilities',
        ci: null,
        severity: step.severity,
        exploited: step.exploited,
        total: matching.length,
        exploitedCount: matching.filter((v) => v.exploited || v.cisaKev).length,
        bySeverity: bySeverity(all),
        lines: matching.slice(0, step.topN).map(line),
      };
      return {
        results: [result(step, 'postgres', QUERY, params, summary.lines.map((l) => ({ ...l })), elapsed(), summary, summary.lines.map((l) => l.ciId))],
        clarification: null,
      };
    } catch (err) {
      return failure(step, 'postgres', QUERY, params, elapsed(), err);
    }
  }

  /** One CVE: what it is, the software and hosts it affects, and the business services those hosts reach. */
  private async cve(step: VulnerabilityParams, context: SkillContext, cveId: string, elapsed: () => number): Promise<SkillOutcome> {
    const found = (await this.software.vulnerabilityCounts(context.tenantId)).find((v) => v.cveId.toUpperCase() === cveId);
    if (found === undefined) {
      // Not a CVE id the estate records: the name is resolved like any other (asked back when nothing matches).
      return this.affecting({ ...step, names: [cveId] }, context, elapsed);
    }
    const affected = await this.software.affectedBy(context.tenantId, found.ci.id);
    const reached = await this.software.servicesReached(context.tenantId, affected.hostIds);
    const summary: CveSummary = {
      kind: 'cve',
      line: line(found),
      title: found.title,
      patchAvailable: found.patchAvailable,
      fixedIn: found.fixedIn,
      software: affected.software.map((s) => s.displayName),
      services: reached.services.map((s) => ({ ciId: s.service.id, name: s.service.displayName, predicted: s.predicted })),
      truncated: reached.truncated,
    };
    const rows = reached.services.map((s) => ({ id: s.service.id, service: s.service.displayName, predicted: s.predicted, tier: s.tier }));
    return {
      results: [
        result(step, 'postgres', 'SoftwareService.affectedBy + servicesReached: affected software, its hosts, their upstream impact closure', { cveId, hosts: affected.hostIds.length }, rows, elapsed(), summary, [
          found.ci.id,
          ...reached.services.map((s) => s.service.id),
        ]),
      ],
      clarification: null,
    };
  }

  /** The CVEs affecting each named CI. */
  private async affecting(step: VulnerabilityParams, context: SkillContext, elapsed: () => number): Promise<SkillOutcome> {
    const named = await resolveNames(this.resolver, context, step.names);
    if (named.cis === null) return { results: [], clarification: named.clarification };
    const results = await Promise.all(
      named.cis.map(async (ci) => {
        const affecting = (await this.software.vulnerabilityCounts(context.tenantId, ci.id)).filter(
          (v) => (step.severity === null || v.severity === step.severity) && (!step.exploited || v.exploited || v.cisaKev),
        );
        const summary: VulnerabilitiesSummary = {
          kind: 'vulnerabilities',
          ci: { ciId: ci.id, name: ci.displayName },
          severity: step.severity,
          exploited: step.exploited,
          total: affecting.length,
          exploitedCount: affecting.filter((v) => v.exploited || v.cisaKev).length,
          bySeverity: bySeverity(affecting),
          lines: affecting.slice(0, step.topN).map(line),
        };
        return result(
          step,
          'postgres',
          'SoftwareService.vulnerabilityCounts(ciId): CVEs of software installed on the CI, or of the CI itself',
          { ciId: ci.id, severity: step.severity, exploited: step.exploited },
          summary.lines.map((l) => ({ ...l })),
          elapsed(),
          summary,
          [ci.id, ...summary.lines.map((l) => l.ciId)],
        );
      }),
    );
    return { results, clarification: null };
  }
}
