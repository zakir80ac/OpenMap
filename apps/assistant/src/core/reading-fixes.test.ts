// T-142 REQ-AI-007 — readings the live audit of 2026-12-02 found wrong: dependency direction, failure wording, words
// that only look like impact, addresses as names, Arabic "top N" and article-bearing terms after a clitic.
import { describe, expect, it } from 'vitest';
import { classify } from './intent.js';
import { plan } from './plan.js';
import { isFollowUp } from './conversation.js';

function impactStep(question: string) {
  const c = classify(question);
  const step = plan(c, question).steps[0];
  return { intent: c.intent, step };
}

describe('reading the questions the audit found misread', () => {
  it('"which services depend on X" walks upstream, "what does X depend on" downstream', () => {
    const up = impactStep('Which business services depend on db-ryd-ora-cbs-01?');
    expect(up.step).toMatchObject({ skill: 'impact', direction: 'upstream', names: ['db-ryd-ora-cbs-01'] });
    expect(impactStep('Which applications rely on db-ryd-ora-cbs-01?').step).toMatchObject({
      direction: 'upstream',
    });
    expect(impactStep('What does db-ryd-ora-cbs-01 depend on?').step).toMatchObject({
      direction: 'downstream',
    });
    expect(impactStep('What does db-ryd-ora-cbs-01 rely on?').step).toMatchObject({
      direction: 'downstream',
    });
  });
  it('"what happens if X fails" is an impact question', () => {
    expect(impactStep('What happens if db-ryd-ora-cbs-01 fails?').step).toMatchObject({
      skill: 'impact',
      names: ['db-ryd-ora-cbs-01'],
    });
  });
  it('"hosts affected by vulnerabilities" is not an impact question', () => {
    expect(classify('How many hosts are affected by vulnerabilities?').intent).not.toBe('impact');
  });
  it('load balancers and database clusters are types, not a load measurement or databases', () => {
    const lb = classify('How many load balancers do we have?');
    expect(lb.entities.types[0]).toBe('load_balancer');
    expect(lb.entities.measurement).toBeNull();
    expect(classify('How many database clusters are there?').entities.types[0]).toBe('database_cluster');
  });
  it('a health question stands on its own after another question', () => {
    expect(isFollowUp(classify('Which hosts are down?'))).toBe(false);
  });
  it('an address or prefix is a name', () => {
    expect(classify('What is the utilisation of subnet 10.1.1.0/24?').entities.names).toContain(
      '10.1.1.0/24',
    );
  });
  it('"أعلى 5" asks for five', () => {
    expect(classify('ما أعلى 5 مضيفين في استخدام المعالج؟').entities.topN).toBe(5);
  });
  it('an article-bearing term matches after the clitic that absorbs the article', () => {
    expect(classify('ما متوسط استخدام المعالج للمضيفين؟').entities.measurement).not.toBeNull();
    expect(classify('أي المضيفين لديهم أعلى استخدام للمعالج؟').entities.measurement).not.toBeNull();
  });
});
