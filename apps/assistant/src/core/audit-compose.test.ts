// T-142 REQ-AI-007 (ADR-082) — answers the live audit found misleading, worded right in both locales.
import { describe, expect, it } from 'vitest';
import { createTranslator } from '@openmap/i18n';
import { composeAll, composeSummary, proseRequirements } from './compose.js';

const en = createTranslator('en');
const ar = createTranslator('ar');

describe('answers the audit found misleading', () => {
  it('a grouping no relationship supports is said, never "0 for each of 0"', () => {
    const { text } = composeSummary(
      {
        kind: 'density',
        type: 'host',
        counterpart: 'vulnerability',
        relationship: 'any',
        avg: 0,
        max: 0,
        groups: 0,
        total: 0,
        filters: [],
        top: [],
      },
      en,
      'en',
    );
    expect(text).toContain('No relationship joins hosts to vulnerabilities');
  });
  it('a ranking leads with the groups holding the most', () => {
    const { text } = composeSummary(
      {
        kind: 'density',
        type: 'host',
        counterpart: 'pdu',
        relationship: 'powered_by',
        avg: 21.28,
        max: 25,
        groups: 94,
        total: 2000,
        filters: [],
        top: [{ name: 'RYD-DH01-A-06 PDU-A', count: 25 }],
      },
      en,
      'en',
    );
    expect(text.startsWith('The PDUs with the most hosts: RYD-DH01-A-06 PDU-A: 25.')).toBe(true);
  });
  it('what a CI depends on lists its dependencies, not "no business service"', () => {
    const { text } = composeSummary(
      {
        kind: 'impact',
        root: { ciId: 'h', name: 'db-ryd-ora-cbs-01' },
        direction: 'downstream',
        services: [],
        down: 0,
        degraded: 0,
        nodes: 12,
        dependencies: [{ name: 'RYD-DH01-A-04 PDU-A', type: 'pdu' }],
      },
      en,
      'en',
    );
    expect(text).toContain('db-ryd-ora-cbs-01 depends directly on 1 items (12 down the whole chain)');
    expect(text).toContain(': RYD-DH01-A-04 PDU-A.');
  });
  it('what a business service depends on is its parts', () => {
    const { text } = composeSummary(
      {
        kind: 'impact',
        root: { ciId: 's', name: 'Card Issuing' },
        direction: 'downstream',
        services: [],
        down: 0,
        degraded: 0,
        nodes: 0,
        dependencies: [{ name: 'aml', type: 'application' }],
        rootType: 'business_service',
      },
      en,
      'en',
    );
    expect(text).toBe('Card Issuing is made of 1 parts: aml.');
  });
  it('a type that carries no attribute of the family says so in Arabic', () => {
    const { text } = composeSummary({ kind: 'missingAttribute', type: 'subnet', family: 'site' }, ar, 'ar');
    expect(text).not.toMatch(/[a-z]{4,}/);
  });
  it('a failed step is worded in the answer language, the technical reason left out', () => {
    expect(
      composeAll([{ summary: null, error: 'Neo4jError: transaction timed out' }], ar, 'ar').text,
    ).not.toContain('Neo4jError');
  });
  it('incident and anomaly lists are never reworded by the model', () => {
    expect(
      proseRequirements(
        { kind: 'incidents', open: true, lines: [], total: 0, scopeName: null, days: null },
        en,
      ),
    ).toBeNull();
    expect(proseRequirements({ kind: 'anomalies', rule: null, lines: [] }, en)).toBeNull();
  });
});
