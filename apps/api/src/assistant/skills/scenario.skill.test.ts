// T-009 REQ-AI-004 REQ-BSM-003 (ADR-082) — the what-if briefing's arrangement of a simulation.
import { describe, expect, it } from 'vitest';
import type { AffectedServiceView } from '../../graph/graph.types.js';
import type { CiRecord } from '../../ci/ci.types.js';
import { arrangeScenario } from './scenario.skill.js';

const ci = (id: string): CiRecord => ({ id, displayName: id.toUpperCase() }) as unknown as CiRecord;
const svc = (
  id: string,
  predicted: AffectedServiceView['predicted'],
  tier: number,
  path: string[],
): AffectedServiceView => ({
  service: ci(id),
  tier,
  predicted,
  path,
  usersAffected: null,
  revenueAtRiskPerHour: null,
  slaBudgetRemainingMinutes: null,
  recovery: null,
});
const names = new Map(['host1', 'host2', 'cluster', 'aml', 'web'].map((id) => [id, id.toUpperCase()]));
const totals = (down: number, degraded: number) => ({
  servicesDown: down,
  servicesDegraded: degraded,
  usersAffected: 0,
  revenueAtRiskPerHour: null,
});

describe('arrangeScenario', () => {
  it('restores first the failed component that takes the most critical services down', () => {
    const sim = {
      services: [
        svc('atm', 'degraded', 1, ['host2', 'web', 'atm']),
        svc('mobile', 'down', 2, ['host1', 'cluster', 'aml', 'mobile']),
        svc('money', 'down', 3, ['host1', 'cluster', 'aml', 'money']),
        svc('spared', 'unaffected', 1, ['host2', 'spared']),
      ],
      totals: totals(2, 1),
    };
    const s = arrangeScenario({ kind: 'failed', runbook: null, failedCiIds: ['host2', 'host1'] }, sim, names);
    expect(s.roots.map((r) => r.name)).toEqual(['HOST1', 'HOST2']);
    expect(s.roots[0]?.services.map((x) => x.name)).toEqual(['MOBILE', 'MONEY']);
    expect(s.spared).toBe(1);
    expect(s.components).toEqual(['HOST2', 'HOST1']);
    expect(s.atRisk).toBe(false);
  });
  it('names the component nearest the services that several of them fail through', () => {
    const sim = {
      services: [
        svc('mobile', 'down', 2, ['host1', 'cluster', 'aml', 'mobile']),
        svc('money', 'down', 3, ['host1', 'cluster', 'aml', 'money']),
      ],
      totals: totals(2, 0),
    };
    const s = arrangeScenario({ kind: 'failed', runbook: null, failedCiIds: ['host1'] }, sim, names);
    // cluster and aml carry the same two services; aml is nearer them, the failed host itself is not a shared cause.
    expect(s.shared).toEqual([{ ciId: 'aml', name: 'AML', services: ['MOBILE', 'MONEY'] }]);
  });
  it('leaves out a shared cause whose services all fail through a larger one', () => {
    const sim = {
      services: [
        svc('pos', 'degraded', 3, ['host1', 'mon', 'web', 'pos']),
        svc('atm', 'degraded', 1, ['host1', 'mon', 'web', 'atm']),
        svc('swift', 'degraded', 2, ['host1', 'mon', 'api', 'swift']),
      ],
      totals: totals(0, 3),
    };
    const s = arrangeScenario(
      { kind: 'failed', runbook: null, failedCiIds: ['host1'] },
      sim,
      new Map([...names, ['mon', 'MON'], ['api', 'API']]),
    );
    // mon carries all three; web carries two of them and adds nothing.
    expect(s.shared.map((x) => x.name)).toEqual(['MON']);
  });
  it('an at-risk condition exposes services rather than failing them', () => {
    const sim = { services: [svc('mobile', 'at_risk', 2, ['host1', 'mobile'])], totals: totals(0, 0) };
    const s = arrangeScenario({ kind: 'end_of_life', runbook: null, failedCiIds: ['host1'] }, sim, names);
    expect(s.atRisk).toBe(true);
    expect(s.exposed).toBe(1);
  });
  it('a scenario that affects no service has no roots and counts the spared ones', () => {
    const sim = { services: [svc('mobile', 'unaffected', 2, ['host1', 'mobile'])], totals: totals(0, 0) };
    const s = arrangeScenario({ kind: 'failed', runbook: null, failedCiIds: ['host1'] }, sim, names);
    expect(s.roots).toEqual([]);
    expect(s.spared).toBe(1);
  });
});
