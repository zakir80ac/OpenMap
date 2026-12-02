// REQ-AI-007 REQ-AI-008 (ADR-028) — the assistant contract (0.5.0): the intents a question is classified into, the
// retrieval skills a plan is made of, the stores they read and the aggregate functions an attribute or
// measurement question may ask for. The GraphQL enums mirror these lists; the console labels them through i18n.
import { z } from 'zod';

/** What the person wants; `unknown` is answered with a clarifying question, never a guess. */
export const ASSISTANT_INTENTS = [
  'lookup',
  'count',
  'attribute_stats',
  'measurement',
  'availability',
  'incidents',
  'impact',
  'history',
  'howto',
  'report',
  /** REQ-AI-006: the open anomaly findings (ADR-053). */
  'anomalies',
  /** REQ-AI-004 (ADR-082): a briefing on a what-if simulation the person ran, asked from the What-if screen. */
  'scenario',
  /** ADR-082: the live health of named CIs, or of a type's CIs by state ("which services are down?"). */
  'health',
  /** ADR-084: end of life and end of support, from the lifecycle catalogue and the asset register. */
  'end_of_life',
  /** ADR-084: vulnerabilities (CVEs), their severity and the CIs they affect. */
  'vulnerabilities',
  /** ADR-084: warranty cover and expiry, from the asset register. */
  'warranty',
  'unknown',
] as const;
export type AssistantIntent = (typeof ASSISTANT_INTENTS)[number];
export const assistantIntentSchema = z.enum(ASSISTANT_INTENTS);

/** Named retrieval steps; every plan is a short list of these with validated parameters. */
export const ASSISTANT_SKILLS = [
  'graph.query',
  'cmdb.attributes',
  'metrics.latest',
  'metrics.series',
  'services.availability',
  'incidents',
  'impact',
  'history',
  'howto',
  'anomalies',
  /** REQ-AI-004 (ADR-082): reads one saved simulation and briefs on it. */
  'impact.scenario',
  /** ADR-082: live health from the graph, the state the Services screen shows. */
  'health',
  /** ADR-084: a named CI's record (type, code, layer, lifecycle, health, key attributes), read without the model. */
  'cmdb.lookup',
  /** ADR-084: release end of support (lifecycle catalogue) and hardware end of support (asset register). */
  'lifecycle.support',
  /** ADR-084: vulnerability counts by severity, the worst CVEs, one CVE's reach, or the CVEs affecting one CI. */
  'security.vulnerabilities',
  /** ADR-084: warranties expired and expiring, or one CI's warranty. */
  'assets.warranty',
] as const;
export type AssistantSkill = (typeof ASSISTANT_SKILLS)[number];
export const assistantSkillSchema = z.enum(ASSISTANT_SKILLS);

export const ASSISTANT_STORES = ['postgres', 'memgraph', 'clickhouse', 'catalogue'] as const;
export type AssistantStore = (typeof ASSISTANT_STORES)[number];

/** Aggregates over an attribute, a relationship fan-out or a measurement. */
export const ASSISTANT_AGGREGATES = ['count', 'avg', 'sum', 'min', 'max', 'distribution'] as const;
export type AssistantAggregate = (typeof ASSISTANT_AGGREGATES)[number];
export const assistantAggregateSchema = z.enum(ASSISTANT_AGGREGATES);

/** A figure the prose rests on; the grounding guard admits only numbers that appear here or in the rows. */
export const assistantFigureSchema = z.object({
  label: z.string().min(1),
  value: z.number(),
  unit: z.string(),
});
export type AssistantFigure = z.infer<typeof assistantFigureSchema>;

/** One executed retrieval step as the person can inspect it. */
export const assistantEvidenceSchema = z.object({
  skill: assistantSkillSchema,
  store: z.enum(ASSISTANT_STORES),
  query: z.string(),
  params: z.record(z.string(), z.unknown()),
  rows: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  error: z.string().nullable(),
});
export type AssistantEvidence = z.infer<typeof assistantEvidenceSchema>;

export const assistantOptionSchema = z.object({ label: z.string().min(1), value: z.string().min(1) });
export type AssistantOption = z.infer<typeof assistantOptionSchema>;

/** The question the assistant asks back when a name is ambiguous or the intent is unclear. */
export const assistantClarificationSchema = z.object({
  question: z.string().min(1),
  options: z.array(assistantOptionSchema),
});
export type AssistantClarification = z.infer<typeof assistantClarificationSchema>;

/**
 * REQ-AI-008 — the answer persisted on a conversation turn. CIs are kept by id and resolved when the thread is read;
 * `context` is the resolved reading of the question (intent and entities, as the assistant package shapes them) so
 * the next turn can fill its gaps from it ("and last month?" inherits the subject, "and for VMs?" the measurement).
 */
export const assistantTurnAnswerSchema = z.object({
  text: z.string(),
  cypher: z.string(),
  rows: z.array(z.record(z.string(), z.unknown())),
  ciIds: z.array(z.string()),
  intent: assistantIntentSchema,
  confidence: z.number().min(0).max(1),
  figures: z.array(assistantFigureSchema),
  evidence: z.array(assistantEvidenceSchema),
  followUps: z.array(z.string()),
  clarification: assistantClarificationSchema.nullable(),
  grounded: z.boolean(),
  context: z.object({ intent: assistantIntentSchema, entities: z.record(z.string(), z.unknown()) }),
});
export type AssistantTurnAnswer = z.infer<typeof assistantTurnAnswerSchema>;

/** How a persisted turn ended: an answer, a question back, or every step failed. */
export const ASSISTANT_TURN_OUTCOMES = ['answered', 'clarified', 'failed'] as const;
export type AssistantTurnOutcome = (typeof ASSISTANT_TURN_OUTCOMES)[number];
