// REQ-AI-007 (ADR-028) — what every skill receives and returns. A skill runs one plan step against a store and
// hands back the structured result (query, parameters, rows, duration, typed summary) or a clarification when a
// name in the question is ambiguous or unknown; it never words the answer and never throws for an empty estate.
import { ASSISTANT, TIME, type Locale } from '@openmap/constants';
import type { Clarification, SkillResult, Summary } from '@openmap/assistant';
import type { AssistantStore, CiType } from '@openmap/contracts';
import type { CiRecord } from '../../ci/ci.types.js';
import type { EntityResolver, NameResolution } from '../entity.resolver.js';

export interface SkillContext {
  tenantId: string;
  locale: Locale;
  question: string;
  /** CI types the question named; an ambiguous name is narrowed to them before the person is asked. */
  types: readonly CiType[];
}

export interface SkillOutcome {
  results: SkillResult[];
  clarification: Clarification | null;
}

export function startTimer(): () => number {
  const started = Date.now();
  return () => Date.now() - started;
}

export function clip(query: string): string {
  return query.length > ASSISTANT.evidenceQueryMaxLength
    ? query.slice(0, ASSISTANT.evidenceQueryMaxLength)
    : query;
}

/** Positional SQL parameters as a record for the evidence. */
export function paramsOf(values: readonly unknown[]): Record<string, unknown> {
  return Object.fromEntries(values.map((v, i) => ['$' + String(i + 1), v]));
}

export function result(
  step: SkillResult['step'],
  store: AssistantStore,
  query: string,
  params: Record<string, unknown>,
  rows: Array<Record<string, unknown>>,
  durationMs: number,
  summary: Summary | null,
  ciIds: string[] = [],
): SkillResult {
  return { step, store, query: clip(query), params, rows, durationMs, error: null, summary, ciIds };
}

export function failed(
  step: SkillResult['step'],
  store: AssistantStore,
  query: string,
  params: Record<string, unknown>,
  durationMs: number,
  error: string,
): SkillResult {
  return { step, store, query: clip(query), params, rows: [], durationMs, error, summary: null, ciIds: [] };
}

/** The clarification for a name that is ambiguous or unknown; the options re-ask the question with the exact code. */
export function nameClarification(resolution: NameResolution, question: string): Clarification {
  const candidates = resolution.exact.length > 0 ? resolution.exact : resolution.close;
  const options = candidates
    .slice(0, ASSISTANT.clarificationChoices)
    .map((ci: CiRecord) => ({
      label: ci.displayName + ' (' + ci.code + ')',
      value: replaceName(question, resolution.name, ci.code),
    }));
  if (resolution.exact.length > 1) return { key: 'assistant.clarify.which', params: { name: resolution.name }, options };
  // "Did you mean one of these?" only when there is something to choose from.
  return options.length > 0
    ? { key: 'assistant.clarify.noMatch', params: { name: resolution.name }, options }
    : { key: 'assistant.clarify.noMatchNone', params: { name: resolution.name }, options };
}

/**
 * The question with the name replaced by the chosen code, whatever case the person typed it in (the resolver works on
 * the lower-cased name), so choosing an option asks the question again about that CI.
 */
export function replaceName(question: string, name: string, code: string): string {
  const at = question.toLowerCase().indexOf(name.toLowerCase());
  return at < 0 ? question + ' (' + code + ')' : question.slice(0, at) + code + question.slice(at + name.length);
}

/** The one CI a name settles on, or null when the person has to choose. */
export function settled(resolution: NameResolution): CiRecord | null {
  return resolution.exact.length === 1 ? (resolution.exact[0] ?? null) : null;
}

/** What resolving a question's names gives a skill: every name's CI, or the clarification for the first that needs one. */
export type Named = { cis: CiRecord[]; clarification: null } | { cis: null; clarification: Clarification };

/**
 * ADR-084 — names resolved as every named skill resolves them: across every type, narrowed to `types` (the question's,
 * or the skill's subjects) only when a name is ambiguous; a name that settles on nothing is asked back.
 */
export async function resolveNames(
  resolver: Pick<EntityResolver, 'resolve'>,
  context: SkillContext,
  names: readonly string[],
  types: readonly CiType[] = context.types,
  /** Among several exact matches, the ones the skill has something on (an asset with a warranty); one of them settles. */
  prefer: ((cis: CiRecord[]) => Promise<CiRecord[]>) | null = null,
): Promise<Named> {
  const resolutions = await Promise.all(
    names.map(async (name) => {
      const all = await resolver.resolve(context.tenantId, name);
      if (all.exact.length <= 1) return all;
      const narrowed = types.length === 0 ? all : await resolver.resolve(context.tenantId, name, types);
      const candidates = narrowed.exact.length > 0 ? narrowed : all;
      if (candidates.exact.length <= 1 || prefer === null) return candidates;
      const preferred = await prefer(candidates.exact);
      return preferred.length === 1 ? { ...candidates, exact: preferred } : candidates;
    }),
  );
  const unsettled = resolutions.find((r) => settled(r) === null);
  if (unsettled !== undefined) return { cis: null, clarification: nameClarification(unsettled, context.question) };
  return { cis: resolutions.map((r) => settled(r)).filter((c): c is CiRecord => c !== null), clarification: null };
}

/** A failed step's outcome, with the error's message as the reason the evidence shows. */
export function failure(
  step: SkillResult['step'],
  store: AssistantStore,
  query: string,
  params: Record<string, unknown>,
  durationMs: number,
  err: unknown,
): SkillOutcome {
  return {
    results: [failed(step, store, query, params, durationMs, err instanceof Error ? err.message : String(err))],
    clarification: null,
  };
}

/** Whole days from now to an ISO day or instant: negative when it has passed. */
export function daysUntil(iso: string, now: Date): number {
  return Math.ceil((Date.parse(iso) - now.getTime()) / TIME.msPerDay);
}
