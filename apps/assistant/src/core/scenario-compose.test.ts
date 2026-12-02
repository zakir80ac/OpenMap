// T-142 REQ-AI-004 (ADR-082) — the what-if briefing's wording, in both locales.
import { describe, expect, it } from 'vitest';
import { createTranslator } from '@openmap/i18n';
import { composeSummary, hasContent } from './compose.js';
import type { Summary } from './types.js';

const briefing: Extract<Summary, { kind: 'scenario' }> = {
  kind: 'scenario',
  condition: 'failed',
  atRisk: false,
  components: ['db-ryd-ora-aml-01'],
  roots: [
    {
      ciId: 'h1',
      name: 'db-ryd-ora-aml-01',
      services: [
        { name: 'ATM Network', predicted: 'down', tier: 1 },
        { name: 'Mobile Banking', predicted: 'degraded', tier: 2 },
      ],
    },
  ],
  shared: [{ ciId: 'a1', name: 'aml', services: ['ATM Network', 'Mobile Banking'] }],
  down: 1,
  degraded: 1,
  exposed: 0,
  spared: 3,
  runbook: { code: 'RB-7', title: 'Oracle failover', steps: 4, minutes: 25 },
};

describe('the what-if briefing', () => {
  it('says what to restore first, the shared cause, the runbook and the spared services', () => {
    const { text, figures } = composeSummary(briefing, createTranslator('en'), 'en');
    expect(text).toContain('Restoring db-ryd-ora-aml-01 restores every affected service');
    expect(text).toContain('ATM Network (Down)');
    expect(text).toContain('Mobile Banking (Degraded)');
    expect(text).toContain('share one cause, aml');
    expect(text).toContain('RB-7');
    expect(text).toContain('3 more services');
    expect(figures.map((f) => f.value)).toEqual([1, 1]);
    expect(hasContent(briefing)).toBe(true);
  });
  it('words the states in Arabic, never the raw enum values', () => {
    const { text } = composeSummary(briefing, createTranslator('ar'), 'ar');
    expect(text).not.toMatch(/\((down|degraded)\)/);
    expect(text).toContain('db-ryd-ora-aml-01');
  });
  it('an untimed runbook and an unaffected scenario read correctly', () => {
    const untimed = composeSummary(
      { ...briefing, runbook: { ...briefing.runbook!, minutes: null } },
      createTranslator('en'),
      'en',
    );
    expect(untimed.text).toContain('not every step has a time estimate');
    const none = composeSummary(
      { ...briefing, roots: [], shared: [], down: 0, degraded: 0 },
      createTranslator('en'),
      'en',
    );
    expect(none.text).toContain('no business service is affected');
    expect(hasContent({ ...briefing, roots: [] })).toBe(false);
  });
  it('several failed components are put in order, the most critical first', () => {
    const second = {
      ciId: 'h2',
      name: 'mon-ryd-01',
      services: [{ name: 'POS Network', predicted: 'degraded', tier: 3 }],
    };
    const { text } = composeSummary(
      { ...briefing, roots: [...briefing.roots, second] },
      createTranslator('en'),
      'en',
    );
    expect(text).toContain('Restore db-ryd-ora-aml-01 first');
    expect(text).toContain('Then mon-ryd-01');
    expect(text.indexOf('db-ryd-ora-aml-01 first')).toBeLessThan(text.indexOf('Then mon-ryd-01'));
  });
  it('says plainly when nothing goes down', () => {
    const { text } = composeSummary({ ...briefing, down: 0, degraded: 3 }, createTranslator('en'), 'en');
    expect(text).toContain('no service goes down');
  });
  it('an at-risk condition remediates rather than restores', () => {
    const { text } = composeSummary(
      { ...briefing, atRisk: true, condition: 'end_of_life', exposed: 2 },
      createTranslator('en'),
      'en',
    );
    expect(text).toContain('Remediating db-ryd-ora-aml-01');
    expect(text).not.toContain('Restore');
  });
});
