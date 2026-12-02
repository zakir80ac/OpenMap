// REQ-AI-007 REQ-AI-008 (ADR-028) — the shapes the levels of a conversation hand each other: a plan of skill steps with
// validated parameters, the structured result each step returns (query, rows, duration, a typed summary), and the
// clarification the plan asks for instead of guessing. The API executes steps; this package decides and composes.
import type {
  AnomalyRule,
  AssistantAggregate,
  AssistantOption,
  AssistantSkill,
  AssistantStore,
  CiType,
  HealthState,
} from '@openmap/contracts';
import type { MessageKey, Params } from '@openmap/i18n';
import type { GroupBy } from './intent.js';
import type { AttributeFamilyId, MeasurementName, PeriodSpec } from './vocabulary.js';

export const HOWTO_TOPICS = [
  'cmdb',
  'ipam',
  'dcim',
  'assets',
  'services',
  'impact',
  'discovery',
  'dashboards',
  'settings',
  'assistant',
  'reports',
  'layers',
] as const;
export type HowtoTopic = (typeof HOWTO_TOPICS)[number];

export type ImpactDirection = 'upstream' | 'downstream';

export type SkillParams =
  | { skill: 'graph.query'; question: string }
  | {
      skill: 'cmdb.attributes';
      type: CiType;
      aggregate: AssistantAggregate;
      family: AttributeFamilyId | null;
      groupBy: GroupBy | null;
      filters: string[];
      health: HealthState | null;
      topN: number;
      /** ADR-082: with a type grouping, also list the groups holding the most (a ranking question). */
      rank: boolean;
    }
  | {
      skill: 'metrics.latest';
      metric: MeasurementName;
      type: CiType;
      aggregate: AssistantAggregate;
      /** REQ-AI-008: a named CI narrows the latest sample to it ("CPU of host X"). */
      names: string[];
      filters: string[];
      topN: number;
    }
  | {
      /** REQ-AI-008: a measurement over a rolling window ("CPU of host X over the last 7 days"). */
      skill: 'metrics.series';
      metric: MeasurementName;
      type: CiType;
      aggregate: AssistantAggregate;
      names: string[];
      filters: string[];
      /** Window length and how far back it ends (0 = up to now): "last month" as a window is 720 h ending 720 h ago. */
      hours: number;
      offsetHours: number;
    }
  | { skill: 'services.availability'; granularity: PeriodSpec['granularity']; back: number; names: string[] }
  /** `hours` is the window the question names ("last week"), ending `offsetHours` ago; null for all of them. */
  | { skill: 'incidents'; open: boolean; names: string[]; hours: number | null; offsetHours: number }
  /** REQ-AI-006: the open anomaly findings, of one rule or all. */
  | { skill: 'anomalies'; rule: AnomalyRule | null }
  | { skill: 'impact'; names: string[]; direction: ImpactDirection }
  | { skill: 'history'; names: string[]; period: PeriodSpec | null }
  | { skill: 'howto'; topic: HowtoTopic }
  /** REQ-AI-004 (ADR-082): a briefing on one saved what-if simulation, asked from the What-if screen. */
  | { skill: 'impact.scenario'; simulationId: string }
  /** ADR-082: named CIs' health, or a type's CIs in one state (or counted by state when none is named). */
  | { skill: 'health'; type: CiType | null; health: HealthState | null; names: string[]; topN: number };

export type PlanStep = SkillParams & { skill: AssistantSkill };

/** A choice offered back: a CI (label and id) or a suggested question given as an i18n key the API renders. */
export type ClarificationOption = AssistantOption | { key: MessageKey };

/** A question back to the person, as an i18n key with parameters so the API renders it in the answer's locale. */
export interface Clarification {
  key: MessageKey;
  params: Params;
  options: ClarificationOption[];
}

export interface Plan {
  steps: PlanStep[];
  clarification: Clarification | null;
}

export interface GroupCount {
  label: string;
  count: number;
  /** The aggregate within the group when the question asked for one ("average memory per site"), else null. */
  value: number | null;
}

export interface RankedCi {
  ciId: string;
  name: string;
  value: number;
}

export interface AvailabilityLine {
  ciId: string;
  name: string;
  availabilityPercent: number | null;
  downtimeMinutes: number;
  targetPercent: number | null;
  met: boolean | null;
}

export interface IncidentLine {
  id: string;
  title: string;
  severity: string;
  state: string;
  serviceName: string | null;
}

/** REQ-AI-006: one open anomaly finding as the assistant reports it. */
export interface AnomalyLine {
  id: string;
  rule: AnomalyRule;
  subject: string;
  /** The finding's facts, by key (ADR-053). */
  facts: Record<string, string>;
}

/** A failed component of a what-if and the affected services it reaches, worst first. */
export interface ScenarioRoot {
  ciId: string;
  name: string;
  services: Array<{ name: string; predicted: string; tier: number }>;
}

/** A component between the failed ones and the services that several affected services fail through. */
export interface ScenarioShared {
  ciId: string;
  name: string;
  services: string[];
}

export interface ImpactLine {
  ciId: string;
  name: string;
  predicted: string;
}

/** What a skill found, typed so the composer can word it and the guard can check the model's prose against it. */
export type Summary =
  | { kind: 'count'; type: CiType; count: number; filters: string[]; health: HealthState | null }
  | {
      kind: 'groups';
      type: CiType;
      dimension:
        { kind: 'attribute'; family: AttributeFamilyId; key: string } | { kind: 'type'; type: CiType };
      groups: GroupCount[];
      total: number;
      filters: string[];
      /** Unit of `GroupCount.value` when the groups carry an aggregate. */ unit: string;
    }
  | {
      kind: 'aggregate';
      type: CiType;
      family: AttributeFamilyId;
      key: string;
      aggregate: Exclude<AssistantAggregate, 'count' | 'distribution'>;
      value: number;
      unit: string;
      count: number;
      filters: string[];
    }
  | {
      kind: 'density';
      type: CiType;
      counterpart: CiType;
      relationship: string;
      avg: number;
      max: number;
      groups: number;
      total: number;
      filters: string[];
      /** ADR-082: the groups holding the most, for a ranking question; empty otherwise. */
      top: Array<{ name: string; count: number }>;
    }
  | {
      kind: 'measurement';
      metric: MeasurementName;
      type: CiType;
      aggregate: AssistantAggregate;
      value: number | null;
      unit: string;
      count: number;
      asOf: string | null;
      ranked: RankedCi[];
      filters: string[];
    }
  | {
      /** REQ-AI-008: a measurement over a window, averaged into buckets; `ci` is the named CI or null for a type. */
      kind: 'series';
      metric: MeasurementName;
      type: CiType;
      ci: { ciId: string; name: string } | null;
      /** CIs that contributed samples. */
      count: number;
      samples: number;
      from: string;
      to: string;
      hours: number;
      avg: number | null;
      min: number | null;
      max: number | null;
      first: number | null;
      last: number | null;
      /** Change from the first to the last bucket as a percentage of the first, or null when it cannot be computed. */
      trendPercent: number | null;
      unit: string;
    }
  | {
      kind: 'availability';
      granularity: PeriodSpec['granularity'];
      back: number;
      periodStart: string;
      lines: AvailabilityLine[];
      estatePercent: number | null;
      belowTarget: number;
      downtimeMinutes: number;
    }
  | {
      kind: 'incidents';
      open: boolean;
      /** The first ASSISTANT.skillRowLimit of `total`. */
      lines: IncidentLine[];
      total: number;
      scopeName: string | null;
      /** The window in days, when the question named one. */
      days: number | null;
    }
  | { kind: 'anomalies'; rule: AnomalyRule | null; lines: AnomalyLine[] }
  | {
      /** ADR-082: live health; `lines` are the named CIs, or the type's CIs in `state`; `counts` when neither is asked. */
      kind: 'health';
      type: CiType | null;
      state: HealthState | null;
      lines: Array<{ ciId: string; name: string; health: HealthState }>;
      /** CIs of the type in the state (or all of them), of which `lines` lists the first. */
      total: number;
      counts: Array<{ health: HealthState; count: number }>;
    }
  /** The CIs of the type carry no attribute of the family asked for, or grouped by: said, not answered with a plain count. */
  | { kind: 'missingAttribute'; type: CiType; family: AttributeFamilyId }
  | {
      /** REQ-AI-004 (ADR-082): what a saved what-if simulation predicts, arranged for the person on call. */
      kind: 'scenario';
      /** The scenario kind (the condition), worded through the impact.condition.<kind>.label message. */
      condition: string;
      /** Whether the condition leaves components running (a vulnerability, an end of life) rather than failing them. */
      atRisk: boolean;
      components: string[];
      /** The failed components that reach an affected service, the one reaching the most critical services first. */
      roots: ScenarioRoot[];
      shared: ScenarioShared[];
      down: number;
      degraded: number;
      /** Services predicted at risk (an at-risk condition). */
      exposed: number;
      /** Services reached that the model predicts keep running. */
      spared: number;
      /** The attached runbook; `minutes` is null when a step carries no estimate. */
      runbook: { code: string; title: string; steps: number; minutes: number | null } | null;
    }
  | {
      kind: 'impact';
      root: { ciId: string; name: string };
      direction: ImpactDirection;
      services: ImpactLine[];
      down: number;
      degraded: number;
      nodes: number;
      /** ADR-082: downstream, what the CI depends on directly (its name and type), nearest first. */
      dependencies: Array<{ name: string; type: CiType }>;
      /** The CI's type: a business service's dependencies are its parts. */
      rootType: CiType | null;
    }
  | {
      kind: 'history';
      ci: { ciId: string; name: string };
      versions: number;
      latestAt: string | null;
      changedKeys: string[];
    }
  | { kind: 'howto'; topic: HowtoTopic }
  | { kind: 'graph'; rows: Array<Record<string, unknown>>; truncated: boolean }
  | { kind: 'unresolvedFilter'; value: string };

export interface SkillResult {
  step: PlanStep;
  store: AssistantStore;
  /** The query as run (SQL, Cypher or the service call), for the evidence. */
  query: string;
  params: Record<string, unknown>;
  rows: Array<Record<string, unknown>>;
  durationMs: number;
  error: string | null;
  summary: Summary | null;
  /** CIs the answer names; the API resolves them for the console to link. */
  ciIds: string[];
}
