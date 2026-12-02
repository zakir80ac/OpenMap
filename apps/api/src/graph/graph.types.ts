// REQ-DEP-001 — view types for impact, path and layer summaries.
import type { CiLayer } from '@openmap/contracts';
import type { CiRecord } from '../ci/ci.types.js';
import type { Money } from '../common/money.js';

export type PredictedState = 'down' | 'degraded' | 'at_risk' | 'unaffected';

export interface ImpactNodeView {
  /**
   * REQ-PERF-002: the node's CI id. The full CI is loaded only when a client selects it (GraphQL ImpactNode.ci through the
   * request's batch loader): a closure can hold tens of thousands of nodes.
   */
  ciId: string;
  depth: number;
  predicted: PredictedState;
  path: string[];
}

export interface AffectedServiceView {
  service: CiRecord;
  tier: number;
  predicted: PredictedState;
  path: string[];
  usersAffected: number | null;
  revenueAtRiskPerHour: Money | null;
  slaBudgetRemainingMinutes: number | null;
  recovery: { description: string; estimatedMinutes: number } | null;
}

export interface ImpactResultView {
  root: CiRecord;
  nodes: ImpactNodeView[];
  services: AffectedServiceView[];
  durationMs: number;
  /**
   * REQ-PERF-002 (ADR-083): true when the closure was wider than GRAPH.impactPanelInlineMaxNodes and the states were
   * not predicted: every node and service but the root reads at_risk until the caller asks again with predictWide.
   */
  deferred: boolean;
}

export interface LayerSummaryView {
  layer: CiLayer;
  count: number;
  healthy: number;
  degraded: number;
  down: number;
  visible: boolean;
}
