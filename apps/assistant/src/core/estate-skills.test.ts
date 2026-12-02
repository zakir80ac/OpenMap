// T-142 REQ-AI-007 (ADR-084) — end of support, vulnerabilities, warranties, a CI's record and container power: read,
// planned and worded deterministically in both locales.
import { describe, expect, it } from 'vitest';
import { ASSETS } from '@openmap/constants';
import { createTranslator } from '@openmap/i18n';
import { composeSummary, hasContent, proseRequirements } from './compose.js';
import { classify } from './intent.js';
import { plan } from './plan.js';
import type { Summary } from './types.js';
import { horizonDaysOf, normalise } from './vocabulary.js';

const en = createTranslator('en');
const ar = createTranslator('ar');
const PLACEHOLDER = /\{\w+\}/;

function stepOf(question: string): Record<string, unknown> {
  const c = classify(question);
  const first = plan(c, question).steps[0];
  return { intent: c.intent, confidence: c.confidence, ...(first ?? {}) };
}

describe('reading the new questions', () => {
  it('end of support: the release kinds, the hardware and the state the question names', () => {
    expect(stepOf('Which operating systems are past end of support?')).toMatchObject({
      intent: 'end_of_life',
      skill: 'lifecycle.support',
      kinds: ['os'],
      hardware: false,
      state: 'ended',
    });
    expect(stepOf('Which releases reach end of support soon?')).toMatchObject({ kinds: [], hardware: true, state: 'ending' });
    expect(stepOf('Which PDUs are end of life?')).toMatchObject({ kinds: [], hardware: true, types: ['pdu'] });
    expect(stepOf('ما أنظمة التشغيل التي انتهى دعمها؟')).toMatchObject({ intent: 'end_of_life', kinds: ['os'], state: 'ended' });
    expect(stepOf('When does support end for host db-ryd-01?')).toMatchObject({ names: ['db-ryd-01'], types: ['host'] });
  });
  it('vulnerabilities: severity, exploited and a CVE id', () => {
    expect(stepOf('Which critical vulnerabilities are open?')).toMatchObject({
      intent: 'vulnerabilities',
      skill: 'security.vulnerabilities',
      severity: 'critical',
      exploited: false,
    });
    expect(stepOf('Which vulnerabilities are known to be exploited?')).toMatchObject({ severity: null, exploited: true });
    expect(stepOf('ما الثغرات الحرجة؟')).toMatchObject({ intent: 'vulnerabilities', severity: 'critical' });
    expect(stepOf('ما الثغرات المعروفة الاستغلال؟')).toMatchObject({ intent: 'vulnerabilities', exploited: true });
    expect(stepOf('Tell me about CVE-2026-1486')).toMatchObject({ intent: 'vulnerabilities', names: ['cve-2026-1486'] });
    // "affected by" reads as vulnerabilities, not impact.
    expect(stepOf('How many hosts are affected by vulnerabilities?')).toMatchObject({ intent: 'vulnerabilities' });
  });
  it('warranties: expired or expiring, within the horizon named', () => {
    expect(stepOf('Which warranties expire in the next 30 days?')).toMatchObject({
      intent: 'warranty',
      skill: 'assets.warranty',
      state: 'expiring',
      days: 30,
    });
    expect(stepOf('Which warranties have expired?')).toMatchObject({ state: 'expired', days: ASSETS.defaultWarrantyHorizonDays });
    expect(stepOf('ما الضمانات التي تنتهي خلال 6 أشهر؟')).toMatchObject({ intent: 'warranty', state: 'expiring', days: 180 });
    expect(stepOf('When does the warranty of host db-ryd-01 end?')).toMatchObject({ names: ['db-ryd-01'], type: 'host' });
  });
  it('horizons in days, weeks, months, years and the current calendar period', () => {
    expect(horizonDaysOf(normalise('in the next 2 weeks'))).toBe(14);
    expect(horizonDaysOf(normalise('within 3 months'))).toBe(90);
    expect(horizonDaysOf(normalise('expiring this year'))).toBe(365);
    expect(horizonDaysOf(normalise('خلال 90 يوما'))).toBe(90);
    expect(horizonDaysOf(normalise('soon'))).toBeNull();
  });
  it('"show me X" is the record of X, confidently, and a type word inside a code is part of the name', () => {
    expect(stepOf('show me ryd-app-01')).toMatchObject({ intent: 'lookup', skill: 'cmdb.lookup', names: ['ryd-app-01'], type: null });
    expect(stepOf('Show me host ryd-app-01')).toMatchObject({ skill: 'cmdb.lookup', type: 'host' });
    expect(classify('Show me host ryd-app-01').confidence).toBeGreaterThanOrEqual(0.6);
    expect(stepOf('اعرض المضيف ryd-app-01')).toMatchObject({ skill: 'cmdb.lookup', type: 'host' });
    // A second type is a list of other CIs, the graph query's to answer.
    expect(stepOf('list hosts in rack ryd-dh01-a-01')).toMatchObject({ skill: 'graph.query' });
  });
  it('power of a rack or a site keeps the container as the subject; a ranking of racks too', () => {
    expect(stepOf('What is the power of rack RYD-DH01-A-01?')).toMatchObject({ skill: 'metrics.latest', metric: 'dcim.power.watts', type: 'rack' });
    expect(stepOf('What is the total power of site Riyadh?')).toMatchObject({ type: 'site', aggregate: 'sum' });
    expect(stepOf('Which racks draw the most power?')).toMatchObject({ type: 'rack', aggregate: 'max' });
    expect(stepOf('Which PDUs draw the most power?')).toMatchObject({ type: 'pdu' });
  });
});

const lifecycle: Summary = {
  kind: 'lifecycle',
  ci: null,
  state: null,
  counts: { supported: 900, ending: 17, ended: 371, unknown: 45 },
  releases: [
    { label: 'Windows Server 2012 R2', count: 371, state: 'ended', endOfSupport: '2023-10-10', daysLeft: -1149 },
    { label: 'F5 BIG-IP 17.1', count: 17, state: 'ending', endOfSupport: '2027-03-31', daysLeft: 119 },
  ],
  hardware: [],
  hardwareAssets: 120,
  hardwareDated: 0,
  endingDays: 180,
};

const cves: Summary = {
  kind: 'vulnerabilities',
  ci: null,
  severity: null,
  exploited: false,
  total: 320,
  exploitedCount: 39,
  bySeverity: [
    { severity: 'critical', count: 32 },
    { severity: 'high', count: 110 },
  ],
  lines: [{ ciId: 'v1', cveId: 'CVE-2026-2434', severity: 'critical', cvss: 9.9, exploited: false, hosts: 11957 }],
};

const warranty: Summary = {
  kind: 'warranty',
  state: null,
  days: 30,
  type: null,
  covered: 45040,
  expired: 20065,
  expiring: 548,
  uncovered: 119638,
  lines: [{ ciId: 'h1', name: 'srv-ryd-build-2395', provider: 'Dell', level: null, endsAt: '2026-12-02', daysLeft: 0 }],
  named: false,
};

const record: Summary = {
  kind: 'record',
  ciId: 'h1',
  name: 'ahv-dmm-c10-01',
  code: 'SRV-AHV-DMM-C10-01',
  type: 'host',
  layer: 'hardware',
  lifecycle: 'discovered',
  health: 'unknown',
  attributes: [
    { family: 'memory', value: '1024' },
    { family: 'site', value: 'DMM-COLO' },
  ],
  relationships: 19,
  observedAt: '2026-10-01T00:00:00.000Z',
};

const power: Summary = {
  kind: 'power',
  metric: 'dcim.power.watts',
  type: 'rack',
  ci: { ciId: 'r1', name: 'DMM-COLO-DH01-A-01' },
  value: 3410,
  sampled: 2,
  pdus: 2,
  ranked: [],
  aggregate: 'sum',
  asOf: '2026-10-01T00:00:00.000Z',
  unit: 'W',
};

describe('wording the new answers', () => {
  it('end of support: counts by state, the releases past it and those reaching it, and the hardware gap', () => {
    const { text, figures } = composeSummary(lifecycle, en, 'en');
    expect(text).toContain('371 are past end of support and 17 reach it within 180 days');
    expect(text).toContain('Windows Server 2012 R2 (371, ended');
    expect(text).toContain('F5 BIG-IP 17.1 (17, ends');
    expect(text).toContain('None of the 120 hardware assets carries an end-of-support date');
    expect(figures.map((f) => f.value)).toEqual([371, 17, 900]);
    expect(composeSummary(lifecycle, ar, 'ar').text).toContain('تجاوزت نهاية الدعم');
  });
  it('a named CI says its release and when its support ends', () => {
    const named: Summary = {
      ...lifecycle,
      ci: { ciId: 'h1', name: 'srv-01' },
      releases: [{ label: 'Windows Server 2012 R2', count: 1, state: 'ended', endOfSupport: '2023-10-10', daysLeft: -1149 }],
    };
    expect(composeSummary(named, en, 'en').text).toMatch(/^srv-01 runs Windows Server 2012 R2, whose support ended on .+ \(1,149 days ago\)\.$/);
  });
  it('vulnerabilities by severity, worst first, in both locales', () => {
    expect(composeSummary(cves, en, 'en').text).toBe(
      '320 vulnerabilities are recorded (critical: 32; high: 110); 39 are known to be exploited. Worst first: CVE-2026-2434 (critical, CVSS 9.9, hosts: 11,957).',
    );
    expect(composeSummary({ ...cves, exploited: true, total: 39 }, en, 'en').text).toMatch(/^39 vulnerabilities are known to be exploited\. Worst/);
    expect(composeSummary(cves, ar, 'ar').text).toContain('CVE-2026-2434 (حرجة');
  });
  it('warranties: counts, the nearest endings and the uncovered', () => {
    const { text } = composeSummary(warranty, en, 'en');
    expect(text).toContain('45,040 assets have a warranty recorded: 20,065 have expired and 548 end within 30 days.');
    expect(text).toContain('Ending first: srv-ryd-build-2395');
    expect(text).toContain('119,638 assets have no warranty recorded.');
    const named: Summary = { ...warranty, named: true, lines: [{ ciId: 'h1', name: 'h-01', provider: 'Lenovo', level: 'Basic NBD', endsAt: '2028-07-06', daysLeft: 582 }] };
    expect(composeSummary(named, en, 'en').text).toMatch(/^The warranty of h-01 from Lenovo, Basic NBD ends on .+ \(in 582 days\)\.$/);
    const none: Summary = { ...named, lines: [{ ciId: 'h1', name: 'h-01', provider: null, level: null, endsAt: null, daysLeft: null }] };
    expect(composeSummary(none, ar, 'ar').text).toBe('لا يوجد ضمان مسجل لـ h-01.');
  });
  it("a CI's record: type, code, layer, lifecycle, health, attributes and relationships", () => {
    const { text } = composeSummary(record, en, 'en');
    expect(text).toContain('ahv-dmm-c10-01 (SRV-AHV-DMM-C10-01) is one of the hosts, in the Hardware layer');
    expect(text).toContain('memory (GB): 1024; site: DMM-COLO');
    expect(text).toContain('It holds 19 relationships');
    expect(composeSummary(record, ar, 'ar').text).toContain('من المضيفين');
  });
  it("a rack's power is its PDUs' sum, with how many report", () => {
    expect(composeSummary(power, en, 'en').text).toMatch(/^DMM-COLO-DH01-A-01 draws 3,410 W in total: the sum of the latest samples of 2 of its 2 PDUs/);
    const ranked: Summary = { ...power, ci: null, aggregate: 'max', value: 8400, ranked: [{ ciId: 'r1', name: 'HQ-SR-B1-G-07', value: 8400 }] };
    expect(composeSummary(ranked, en, 'en').text).toContain('the racks drawing the most power are: HQ-SR-B1-G-07 8,400 W');
  });
  it('every new answer is complete in both locales and never reworded by the model', () => {
    for (const s of [lifecycle, cves, warranty, record, power]) {
      for (const [t, locale] of [[en, 'en'], [ar, 'ar']] as const) expect(composeSummary(s, t, locale).text).not.toMatch(PLACEHOLDER);
      expect(proseRequirements(s, en)).toBeNull();
      expect(hasContent(s)).toBe(true);
    }
  });
});
