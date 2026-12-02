// REQ-AI-001 REQ-AI-007 REQ-AI-008 (ADR-028) — askAssistant: understand → plan → retrieve → compose → follow up. The
// question is classified deterministically (the model only breaks ties), read against the previous turn of its
// conversation when it is a follow-up, planned into skill steps over Postgres, Memgraph and ClickHouse, each step run
// with a timeout and kept as evidence, worded through the message catalogue in the person's locale and, when enabled,
// reworded by the model under the grounding guard. Every turn is persisted on its conversation (created when the
// question opens one). Gated by FEATURE_ASSISTANT and the tenant setting; every question is an outbox event and a
// Prometheus observation.
import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { ASSISTANT, TIME, type Locale } from '@openmap/constants';
import {
  applyVerdict,
  checkGrounding,
  classify,
  composeAll,
  createLlmClient,
  hasContent,
  extractProse,
  proseRequirements,
  intentMessages,
  isFollowUp,
  isSmallTalk,
  parseVerdict,
  plan,
  proseMessages,
  resolveFollowUp,
  suggestFollowUps,
  turnContextOf,
  type Clarification,
  type Classification,
  type LlmClient,
  type PlanStep,
  type SkillResult,
} from '@openmap/assistant';
import type {
  AssistantClarification,
  AssistantEvidence,
  AssistantIntent,
  AssistantTurnOutcome,
} from '@openmap/contracts';
import { createTranslator } from '@openmap/i18n';
import { withSpan } from '@openmap/telemetry';
import { CI_REPOSITORY, type CiRepository } from '../ci/ci.repository.js';
import { ENV, type Env } from '../config/env.module.js';
import { TRACER_NAME } from '../metrics/graphql-metrics.hook.js';
import { MetricsService } from '../metrics/metrics.service.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { TenantSettingsService } from '../tenant/tenant-settings.service.js';
import type { AssistantAnswerView } from './assistant.types.js';
import { ConversationsService } from './conversations.service.js';
import { EntityResolver } from './entity.resolver.js';
import { AttributesSkill } from './skills/attributes.skill.js';
import { ciIdsIn, GraphSkill } from './skills/graph.skill.js';
import { MetricsSkill } from './skills/metrics.skill.js';
import { AnomaliesSkill } from './skills/anomalies.skill.js';
import { ScenarioSkill } from './skills/scenario.skill.js';
import { HealthSkill } from './skills/health.skill.js';
import { LifecycleSkill } from './skills/lifecycle.skill.js';
import { LookupSkill } from './skills/lookup.skill.js';
import { VulnerabilitiesSkill } from './skills/vulnerabilities.skill.js';
import { WarrantySkill } from './skills/warranty.skill.js';
import { ServicesSkill } from './skills/services.skill.js';
import type { SkillContext, SkillOutcome } from './skills/skill.js';

export { ciIdsIn };

type Outcome = AssistantTurnOutcome;

/** Intents whose answer is about a named CI; their unmarked names are looked up (ADR-082). */
const NAMED_INTENTS: ReadonlySet<AssistantIntent> = new Set([
  'impact',
  'history',
  'availability',
  'incidents',
  'measurement',
  'health',
  // ADR-084: "when does support for Core Banking end", "warranty of Head Office Tower".
  'end_of_life',
  'vulnerabilities',
  'warranty',
]);

/** ADR-084: readings that become a CI's record when the question turns out to name one ("what is Mobile Banking?"). */
const LOOKUP_INTENTS: ReadonlySet<AssistantIntent> = new Set(['lookup', 'unknown']);

/** Where a turn is recorded: the conversation it continues (null opens a new one) and the locale it was asked in. */
interface Thread {
  conversationId: string | null;
  locale: Locale;
}

async function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(what + ' timed out after ' + String(ms) + ' ms'));
    }, ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

@Injectable()
export class AssistantService {
  private readonly llm: LlmClient;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(CI_REPOSITORY) private readonly cis: CiRepository,
    private readonly settings: TenantSettingsService,
    private readonly outbox: OutboxService,
    private readonly metrics: MetricsService,
    private readonly attributes: AttributesSkill,
    private readonly measurements: MetricsSkill,
    private readonly services: ServicesSkill,
    private readonly graph: GraphSkill,
    private readonly conversations: ConversationsService,
    private readonly anomalies: AnomaliesSkill,
    private readonly scenarios: ScenarioSkill,
    private readonly healthSkill: HealthSkill,
    private readonly entities: EntityResolver,
    private readonly lookup: LookupSkill,
    private readonly lifecycle: LifecycleSkill,
    private readonly vulnerabilities: VulnerabilitiesSkill,
    private readonly warranties: WarrantySkill,
  ) {
    this.llm = createLlmClient(env);
  }

  async ask(
    tenantId: string,
    actor: string,
    question: string,
    requestedLocale: Locale | null,
    conversationId: string | null = null,
    simulationId: string | null = null,
  ): Promise<AssistantAnswerView> {
    if (!this.env.FEATURE_ASSISTANT)
      throw new ForbiddenException('the assistant is disabled in this deployment (FEATURE_ASSISTANT)');
    const settings = await this.settings.get(tenantId);
    if (!settings.assistantEnabled) throw new ForbiddenException('the assistant is disabled for this tenant');
    const locale = requestedLocale ?? settings.locale;
    const t = createTranslator(locale);
    const started = Date.now();
    const thread: Thread = { conversationId, locale };

    let c = classify(question);
    // REQ-AI-004 (ADR-082): asked from the What-if screen about a simulation, the answer is the briefing on it; the
    // question is the turn's text and is not read for an intent or names.
    if (simulationId !== null) {
      c = { ...c, intent: 'scenario', confidence: 1, matched: ['simulation:' + simulationId] };
      const context: SkillContext = { tenantId, locale, question, types: [] };
      const outcome = await this.runStep({ skill: 'impact.scenario', simulationId }, context);
      return this.compose(tenantId, actor, question, c, outcome.results, started, thread, locale, t);
    }
    // ADR-082: a name the question does not mark ("availability of Mobile Banking last month") is looked up among the
    // CI names before the question is read as a follow-up, which would otherwise borrow the previous turn's name.
    if (c.entities.names.length === 0 && NAMED_INTENTS.has(c.intent)) {
      const names = await this.entities.namesIn(tenantId, question);
      if (names.length > 0)
        // A name found raises the reading's confidence as a marked one would, so the model is not asked to break a tie.
        c = {
          ...c,
          entities: { ...c.entities, names },
          confidence: Math.min(1, c.confidence + ASSISTANT.intentConfidence.name),
          matched: [...c.matched, ...names.map((n) => 'name:' + n)],
        };
    }
    // ADR-084: "what is Mobile Banking?" names a CI the classifier could not mark; it is that CI's record, read without
    // the model. A follow-up ("and last month?") is not, and keeps its reading against the previous turn.
    if (c.entities.names.length === 0 && LOOKUP_INTENTS.has(c.intent) && !(conversationId !== null && isFollowUp(c))) {
      const names = await this.entities.namesIn(tenantId, question);
      if (names.length > 0)
        c = {
          ...c,
          intent: 'lookup',
          entities: { ...c.entities, names },
          confidence: Math.max(c.confidence, ASSISTANT.minIntentConfidence),
          matched: [...c.matched, ...names.map((n) => 'name:' + n)],
        };
    }
    // REQ-AI-008: "and last month?" is read against what the conversation's previous turn resolved to.
    if (conversationId !== null) {
      const previous = await this.conversations.previousContext(tenantId, actor, conversationId);
      c = resolveFollowUp(c, previous);
    }
    if (isSmallTalk(c.normalised)) {
      const answer = this.answer(
        c,
        t('assistant.answer.smallTalk'),
        [],
        suggestFollowUps(c, [], t),
        null,
        true,
        [],
      );
      return this.finish(tenantId, actor, question, c, answer, started, 'answered', thread);
    }
    if (c.intent === 'unknown' || c.confidence < ASSISTANT.minIntentConfidence)
      c = await this.consultModel(c, question);

    const context: SkillContext = { tenantId, locale, question, types: c.entities.types };
    const p = plan(c, question);
    if (p.clarification !== null) {
      const answer = this.answer(
        c,
        t(p.clarification.key, p.clarification.params),
        [],
        suggestFollowUps(c, [], t),
        this.renderClarification(p.clarification, t),
        true,
        [],
      );
      return this.finish(tenantId, actor, question, c, answer, started, 'clarified', thread);
    }

    const results: SkillResult[] = [];
    for (const step of p.steps) {
      const outcome = await this.runStep(step, context);
      if (outcome.clarification !== null) {
        const answer = this.answer(
          c,
          t(outcome.clarification.key, outcome.clarification.params),
          results,
          suggestFollowUps(c, [], t),
          this.renderClarification(outcome.clarification, t),
          true,
          [],
        );
        return this.finish(tenantId, actor, question, c, answer, started, 'clarified', thread);
      }
      results.push(...outcome.results);
    }

    return this.compose(tenantId, actor, question, c, results, started, thread, locale, t);
  }

  /** Words the skills' results, rewords them through the model when allowed, and records the turn. */
  private async compose(
    tenantId: string,
    actor: string,
    question: string,
    c: Classification,
    results: SkillResult[],
    started: number,
    thread: Thread,
    locale: Locale,
    t: ReturnType<typeof createTranslator>,
  ): Promise<AssistantAnswerView> {
    const summaries = results.map((r) => r.summary);
    const composed = composeAll(results, t, locale);
    const cis = await this.cis.findByIds(tenantId, [
      ...new Set([...results.flatMap((r) => r.ciIds), ...ciIdsIn(results.flatMap((r) => r.rows))]),
    ]);
    let text = composed.text;
    let grounded = true;
    // The model rewords only answers with content, and only in the locales the deployment trusts it with: the CPU
    // profile's small model writes English well and Arabic poorly, so ASSISTANT_PROSE_LOCALES keeps Arabic deterministic.
    const proseLocales = this.env.ASSISTANT_PROSE_LOCALES.split(',').map((l) => l.trim());
    // Only answers whose every summary may be reworded are (proseRequirements: breakdowns, rows, impact lists and the
    // what-if briefing stay as composed), and the rewording must keep the subject and the names listed.
    const requirements = results.map((r) => (r.summary === null ? [] : proseRequirements(r.summary, t)));
    if (
      this.env.ASSISTANT_PROSE &&
      requirements.every((req) => req !== null) &&
      proseLocales.includes(locale) &&
      results.some((r) => r.summary !== null && hasContent(r.summary))
    ) {
      const prose = await this.wordWithModel(
        question,
        locale,
        composed.text,
        composed.figures,
        summaries,
        results,
        cis.map((ci) => ci.displayName),
        requirements.flatMap((req) => req ?? []),
      );
      if (prose !== null) text = prose;
      else grounded = false;
    }
    const followUps = suggestFollowUps(c, summaries, t);
    const answer = this.answer(c, text, results, followUps, null, grounded, cis);
    answer.figures = composed.figures;
    const allFailed = results.length > 0 && results.every((r) => r.error !== null);
    return this.finish(
      tenantId,
      actor,
      question,
      c,
      answer,
      started,
      allFailed ? 'failed' : 'answered',
      thread,
    );
  }

  private async consultModel(c: Classification, question: string): Promise<Classification> {
    try {
      const reply = await withTimeout(
        this.llm.complete(intentMessages(question), { maxTokens: ASSISTANT.intentMaxTokens }),
        this.env.LLM_TIMEOUT_MS,
        'intent classification',
      );
      const verdict = parseVerdict(reply.text);
      return verdict === null ? c : applyVerdict(c, verdict);
    } catch {
      // The model is optional here: without its opinion the deterministic reading stands and the person is asked.
      return c;
    }
  }

  private runStep(step: PlanStep, context: SkillContext): Promise<SkillOutcome> {
    const run = (): Promise<SkillOutcome> => {
      switch (step.skill) {
        case 'cmdb.attributes':
          return this.attributes.run(step, context);
        case 'metrics.latest':
          return this.measurements.run(step, context);
        case 'metrics.series':
          return this.measurements.series(step, context);
        case 'services.availability':
          return this.services.availability(step, context);
        case 'incidents':
          return this.services.incidents(step, context);
        case 'anomalies':
          return this.anomalies.run(step, context);
        case 'impact.scenario':
          return this.scenarios.run(step, context);
        case 'health':
          return this.healthSkill.run(step, context);
        case 'cmdb.lookup':
          return this.lookup.run(step, context, this.llm);
        case 'lifecycle.support':
          return this.lifecycle.run(step, context);
        case 'security.vulnerabilities':
          return this.vulnerabilities.run(step, context);
        case 'assets.warranty':
          return this.warranties.run(step, context);
        case 'impact':
          return this.graph.impact(step, context);
        case 'history':
          return this.graph.history(step, context);
        case 'graph.query':
          return this.graph.query(step, context, this.llm);
        case 'howto':
          return Promise.resolve({
            results: [
              {
                step,
                store: 'catalogue',
                query: 'howto(' + step.topic + ')',
                params: { topic: step.topic },
                rows: [],
                durationMs: 0,
                error: null,
                summary: { kind: 'howto', topic: step.topic },
                ciIds: [],
              },
            ],
            clarification: null,
          });
      }
    };
    const timeout =
      // A lookup falls back to the graph query when the question lists other CIs ("hosts in rack X").
      step.skill === 'graph.query' || step.skill === 'cmdb.lookup'
        ? this.env.LLM_TIMEOUT_MS + ASSISTANT.skillTimeoutMs
        : ASSISTANT.skillTimeoutMs;
    return withSpan(TRACER_NAME, 'assistant.' + step.skill, { 'openmap.assistant.skill': step.skill }, () =>
      withTimeout(run(), timeout, step.skill).catch((err: unknown) => ({
        results: [
          {
            step,
            store: 'catalogue' as const,
            query: step.skill,
            params: {},
            rows: [],
            durationMs: timeout,
            error: err instanceof Error ? err.message : String(err),
            summary: null,
            ciIds: [],
          },
        ],
        clarification: null,
      })),
    );
  }

  private async wordWithModel(
    question: string,
    locale: Locale,
    deterministicText: string,
    figures: AssistantAnswerView['figures'],
    summaries: SkillResult['summary'][],
    results: SkillResult[],
    names: string[],
    required: string[],
  ): Promise<string | null> {
    try {
      const reply = await withTimeout(
        this.llm.complete(proseMessages({ question, locale, deterministicText, figures, summaries }), {
          maxTokens: ASSISTANT.proseMaxTokens,
        }),
        this.env.LLM_TIMEOUT_MS,
        'prose',
      );
      const prose = extractProse(reply.text);
      const verdict = checkGrounding(prose, {
        figures,
        rows: results.flatMap((r) => r.rows),
        names: [...names, ...figures.map((f) => f.label)],
        question,
        required,
      });
      return verdict.ok ? prose : null;
    } catch {
      return null;
    }
  }

  private renderClarification(
    c: Clarification,
    t: ReturnType<typeof createTranslator>,
  ): AssistantClarification {
    return {
      question: t(c.key, c.params),
      options: c.options.map((o) => ('key' in o ? { label: t(o.key), value: t(o.key) } : o)),
    };
  }

  private answer(
    c: Classification,
    text: string,
    results: SkillResult[],
    followUps: string[],
    clarification: AssistantClarification | null,
    grounded: boolean,
    cis: AssistantAnswerView['cis'],
  ): AssistantAnswerView {
    const graphStep = results.find((r) => r.step.skill === 'graph.query');
    const evidence: AssistantEvidence[] = results.map((r) => ({
      skill: r.step.skill,
      store: r.store,
      query: r.query,
      params: r.params,
      rows: r.rows.length,
      durationMs: r.durationMs,
      error: r.error,
    }));
    return {
      text,
      cypher: graphStep?.query ?? '',
      rows: graphStep?.rows ?? [],
      cis,
      intent: c.intent,
      confidence: Number(c.confidence.toFixed(ASSISTANT.decimals)),
      figures: [],
      evidence,
      followUps,
      clarification,
      grounded,
      conversationId: '',
      turnId: '',
    };
  }

  private async finish(
    tenantId: string,
    actor: string,
    question: string,
    c: Classification,
    answer: AssistantAnswerView,
    started: number,
    outcome: Outcome,
    thread: Thread,
  ): Promise<AssistantAnswerView> {
    const intent: AssistantIntent = c.intent;
    this.metrics.assistantQuestions.inc({ intent, outcome });
    this.metrics.assistantDuration.observe({ intent }, (Date.now() - started) / TIME.msPerSecond);
    // REQ-AI-008: the turn is persisted as returned, with the resolved reading the next question may lean on.
    const recorded = await this.conversations.record(
      tenantId,
      actor,
      thread.conversationId,
      question,
      thread.locale,
      outcome,
      {
        text: answer.text,
        cypher: answer.cypher,
        rows: answer.rows,
        ciIds: answer.cis.map((ci) => ci.id),
        intent: answer.intent,
        confidence: answer.confidence,
        figures: answer.figures,
        evidence: answer.evidence,
        followUps: answer.followUps,
        clarification: answer.clarification,
        grounded: answer.grounded,
        context: { intent: c.intent, entities: { ...turnContextOf(c).entities } },
      },
    );
    answer.conversationId = recorded.conversationId;
    answer.turnId = recorded.turnId;
    const failures = answer.evidence.filter((e) => e.error !== null);
    await this.outbox.transaction(tenantId, async (tx) => {
      if (outcome === 'failed' || failures.length > 0) {
        await tx.emit({
          type: 'openmap.assistant.query.failed',
          subject: tenantId,
          data: {
            question,
            intent,
            matched: c.matched,
            failures: failures.map((f) => ({ skill: f.skill, query: f.query, error: f.error })),
            by: actor,
          },
        });
      }
      if (outcome !== 'failed') {
        await tx.emit({
          type: 'openmap.assistant.query.answered',
          subject: tenantId,
          data: {
            question,
            intent,
            confidence: answer.confidence,
            skills: answer.evidence.map((e) => e.skill),
            rows: answer.evidence.reduce((n, e) => n + e.rows, 0),
            clarified: answer.clarification !== null,
            grounded: answer.grounded,
            by: actor,
          },
        });
      }
    });
    return answer;
  }
}
