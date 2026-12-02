// T-142 REQ-AI-007 (ADR-082) — health questions read as health, answered from the live state in both locales.
import { describe, expect, it } from 'vitest';
import { createTranslator } from '@openmap/i18n';
import { composeSummary } from './compose.js';
import { classify } from './intent.js';
import { plan } from './plan.js';

describe('health questions', () => {
  it('a state with a type lists the type in that state', () => {
    const c = classify('Which business services are down?');
    expect(c.intent).toBe('health');
    expect(plan(c, '').steps[0]).toMatchObject({ skill: 'health', type: 'business_service', health: 'down' });
  });
  it('a named CI asks for its own state, not its availability', () => {
    const c = classify('Is "SWIFT Payments" healthy?');
    expect(c.intent).toBe('health');
    expect(plan(c, '').steps[0]).toMatchObject({ skill: 'health', names: ['SWIFT Payments'] });
  });
  it('"the health of X" and "how is X" are health questions without asking the model', () => {
    for (const q of ['What is the health of "Mobile Banking"?', 'How is "SWIFT Payments"?']) {
      const c = classify(q);
      expect(c.intent).toBe('health');
      expect(c.confidence).toBeGreaterThanOrEqual(0.6);
    }
    expect(classify('How is the uptime of the business services this month?').intent).toBe('availability');
  });
  it('a count of a state stays a count', () => {
    expect(classify('How many hosts are down?').intent).not.toBe('health');
  });
  it('words a named state, an unmonitored CI and a breakdown', () => {
    const t = createTranslator('en');
    const named = composeSummary(
      {
        kind: 'health',
        type: 'business_service',
        state: null,
        lines: [{ ciId: 'a', name: 'SWIFT Payments', health: 'unknown' }],
        total: 1,
        counts: [],
      },
      t,
      'en',
    );
    expect(named.text).toContain('SWIFT Payments has no health signal yet');
    const none = composeSummary(
      { kind: 'health', type: 'business_service', state: 'down', lines: [], total: 0, counts: [] },
      t,
      'en',
    );
    expect(none.text).toBe('No business services are down.');
    const counts = composeSummary(
      {
        kind: 'health',
        type: 'business_service',
        state: null,
        lines: [],
        total: 15,
        counts: [{ health: 'unknown', count: 15 }],
      },
      createTranslator('ar'),
      'ar',
    );
    expect(counts.text).not.toContain('unknown');
  });
});
