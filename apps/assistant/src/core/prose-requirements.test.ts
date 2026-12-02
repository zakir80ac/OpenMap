// T-142 REQ-AI-007 (ADR-082) — a rewording must keep the answer's subject and names, and some answers are never reworded.
import { describe, expect, it } from 'vitest';
import { createTranslator } from '@openmap/i18n';
import { proseRequirements } from './compose.js';
import { checkGrounding } from './guard.js';

const t = createTranslator('en');

describe('prose requirements', () => {
  it('keeps breakdowns, rows, impact lists and briefings as composed', () => {
    expect(
      proseRequirements(
        {
          kind: 'groups',
          type: 'host',
          dimension: { kind: 'type', type: 'site' },
          groups: [],
          total: 0,
          filters: [],
          unit: '',
        },
        t,
      ),
    ).toBeNull();
    expect(proseRequirements({ kind: 'graph', rows: [] } as never, t)).toBeNull();
  });
  it('a count must keep its subject', () => {
    expect(
      proseRequirements({ kind: 'count', type: 'database', count: 34, filters: [], health: null }, t),
    ).toEqual(['databases']);
  });
});

describe('checkGrounding with required words', () => {
  const context = {
    figures: [{ label: 'databases', value: 34, unit: '' }],
    rows: [],
    names: [],
    question: 'How many database clusters are there?',
  };
  it('rejects prose that answers about another subject', () => {
    const verdict = checkGrounding('There are 34 database clusters.', {
      ...context,
      required: ['databases'],
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain('databases');
  });
  it('accepts prose that keeps them', () => {
    expect(checkGrounding('The estate has 34 databases.', { ...context, required: ['databases'] }).ok).toBe(
      true,
    );
  });
});
