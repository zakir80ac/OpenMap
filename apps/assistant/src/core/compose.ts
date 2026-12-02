// REQ-AI-007 REQ-AI-008 (ADR-028) — level four: compose, the deterministic half. Every skill summary has a wording in both
// locales through the message catalogue, with the figures the sentence rests on listed beside it. The model's prose,
// when enabled, is checked against these figures by the grounding guard and falls back to this text.
import { ASSISTANT, TIME, type Locale } from '@openmap/constants';
import type {
  AnomalyRule,
  AssistantAggregate,
  AssistantFigure,
  AssistantIntent,
  CiType,
} from '@openmap/contracts';
import { isMessageKey, type MessageKey, type Params } from '@openmap/i18n';
import type {
  AvailabilityLine,
  GroupCount,
  HowtoTopic,
  LifecycleLine,
  Summary,
  VulnerabilityLine,
  WarrantyLine,
} from './types.js';
import { MEASUREMENTS, type AttributeFamilyId, type MeasurementName } from './vocabulary.js';

export type Translate = (key: MessageKey, params?: Params) => string;

export interface Composed {
  text: string;
  figures: AssistantFigure[];
}

export function formatNumber(locale: Locale, value: number, decimals = ASSISTANT.decimals): string {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: decimals }).format(value);
}

export function formatDate(locale: Locale, iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(d);
}

function keyOr(key: string, fallback: string, t: Translate): string {
  return isMessageKey(key) ? t(key) : fallback;
}

export function typeLabel(t: Translate, type: CiType): string {
  return keyOr('assistant.type.' + type, type.replaceAll('_', ' '), t);
}

export function attributeLabel(t: Translate, family: AttributeFamilyId): string {
  return keyOr('assistant.attribute.' + family, family, t);
}

export function metricLabel(t: Translate, metric: MeasurementName): string {
  return keyOr('assistant.measurement.' + metric.replaceAll('.', '_'), metric, t);
}

export function aggregateLabel(t: Translate, aggregate: AssistantAggregate): string {
  return keyOr('assistant.aggregate.' + aggregate, aggregate, t);
}

export function intentLabel(t: Translate, intent: AssistantIntent): string {
  return keyOr('assistant.intent.' + intent, intent, t);
}

/** A predicted service state in the answer's language ("Down", "Degraded"), never the raw enum value. */
export function predictedLabel(t: Translate, predicted: string): string {
  return keyOr('impact.predicted.' + predicted, predicted, t);
}

/**
 * REQ-AI-004 (ADR-082) — the briefing on a what-if: what it predicts, which failed component to restore first and what
 * each reaches, the components several services fail through (the shared root cause), the attached runbook, and the
 * services the model spares.
 */
function composeScenario(
  summary: Extract<Summary, { kind: 'scenario' }>,
  t: Translate,
  locale: Locale,
  topN: number,
): Composed {
  const components = listItems(t, summary.components, ASSISTANT.summaryNames);
  const condition = keyOr('impact.condition.' + summary.condition + '.label', summary.condition, t);
  const figures: AssistantFigure[] = [
    { label: t('assistant.answer.downLabel'), value: summary.down, unit: '' },
    { label: t('assistant.answer.degradedLabel'), value: summary.degraded, unit: '' },
  ];
  if (summary.roots.length === 0)
    return {
      text: t('assistant.answer.scenarioNone', {
        components,
        condition,
        spared: formatNumber(locale, summary.spared),
      }),
      figures,
    };
  const down = formatNumber(locale, summary.down);
  const degraded = formatNumber(locale, summary.degraded);
  const parts = [
    summary.atRisk
      ? t('assistant.answer.scenarioAtRisk', {
          components,
          condition,
          count: formatNumber(locale, summary.exposed),
        })
      : summary.down === 0
        ? t('assistant.answer.scenarioDegradedOnly', { components, condition, degraded })
        : summary.degraded === 0
          ? t('assistant.answer.scenarioDownOnly', { components, condition, down })
          : t('assistant.answer.scenario', { components, condition, down, degraded }),
  ];
  // One failed component that reaches services restores them all; several are put in order.
  const single = summary.roots.length === 1;
  summary.roots.forEach((root, index) => {
    const items = listItems(
      t,
      root.services.map((s) =>
        t('assistant.answer.impactItem', { name: s.name, predicted: predictedLabel(t, s.predicted) }),
      ),
      topN,
    );
    const key = single
      ? summary.atRisk
        ? 'assistant.answer.scenarioOnlyAtRisk'
        : 'assistant.answer.scenarioOnly'
      : summary.atRisk
        ? index === 0
          ? 'assistant.answer.scenarioFirstAtRisk'
          : 'assistant.answer.scenarioThenAtRisk'
        : index === 0
          ? 'assistant.answer.scenarioFirst'
          : 'assistant.answer.scenarioThen';
    parts.push(t(key, { ci: root.name, count: formatNumber(locale, root.services.length), items }));
  });
  for (const s of summary.shared)
    parts.push(
      t('assistant.answer.scenarioShared', {
        ci: s.name,
        count: formatNumber(locale, s.services.length),
        items: listItems(t, s.services, topN),
      }),
    );
  if (summary.runbook !== null) {
    const runbook = {
      code: summary.runbook.code,
      title: summary.runbook.title,
      steps: formatNumber(locale, summary.runbook.steps),
    };
    parts.push(
      summary.runbook.minutes === null
        ? t('assistant.answer.scenarioRunbookUntimed', runbook)
        : t('assistant.answer.scenarioRunbook', {
            ...runbook,
            minutes: formatNumber(locale, summary.runbook.minutes),
          }),
    );
  }
  if (summary.spared > 0)
    parts.push(t('assistant.answer.scenarioSpared', { count: formatNumber(locale, summary.spared) }));
  return { text: parts.join(' '), figures };
}

/** ADR-084 — "in 12 days" or "12 days ago", from a signed day count. */
function daysPhrase(t: Translate, locale: Locale, daysLeft: number): string {
  return daysLeft >= 0
    ? t('assistant.answer.inDays', { count: formatNumber(locale, daysLeft) })
    : t('assistant.answer.daysAgo', { count: formatNumber(locale, -daysLeft) });
}

/** ADR-084 — one release or hardware model with its end of support, for a list. */
function lifecycleItem(t: Translate, locale: Locale, l: LifecycleLine): string {
  if (l.endOfSupport === null)
    return t('assistant.answer.lifecycleItemUndated', { label: l.label, count: formatNumber(locale, l.count) });
  return t(l.state === 'ended' ? 'assistant.answer.lifecycleItemEnded' : 'assistant.answer.lifecycleItemEnds', {
    label: l.label,
    count: formatNumber(locale, l.count),
    date: formatDate(locale, l.endOfSupport),
  });
}

/** ADR-084 — the release or hardware line of one named CI. */
function lifecycleOf(t: Translate, locale: Locale, ci: string, l: LifecycleLine, hardware: boolean): string {
  const params = { ci, label: l.label };
  if (l.endOfSupport === null)
    return t(hardware ? 'assistant.answer.lifecycleHardwareUndated' : 'assistant.answer.lifecycleReleaseUndated', params);
  const dated = {
    ...params,
    date: formatDate(locale, l.endOfSupport),
    when: l.daysLeft === null ? '' : daysPhrase(t, locale, l.daysLeft),
  };
  if (hardware)
    return t(l.state === 'ended' ? 'assistant.answer.lifecycleHardwareEnded' : 'assistant.answer.lifecycleHardwareEnds', dated);
  return t(l.state === 'ended' ? 'assistant.answer.lifecycleReleaseEnded' : 'assistant.answer.lifecycleReleaseEnds', dated);
}

/** ADR-084 — end of support: one CI's release and hardware, or the estate's releases by state and its hardware dates. */
function composeLifecycle(
  summary: Extract<Summary, { kind: 'lifecycle' }>,
  t: Translate,
  locale: Locale,
  topN: number,
): Composed {
  if (summary.ci !== null) {
    const ci = summary.ci.name;
    const parts = [
      ...summary.releases.map((l) => lifecycleOf(t, locale, ci, l, false)),
      ...summary.hardware.map((l) => lifecycleOf(t, locale, ci, l, true)),
    ];
    return {
      text: parts.length === 0 ? t('assistant.answer.lifecycleNoneFor', { ci }) : parts.join(' '),
      figures: [...summary.releases, ...summary.hardware]
        .filter((l) => l.daysLeft !== null)
        .map((l) => ({ label: l.label, value: l.daysLeft ?? 0, unit: t('assistant.answer.daysUnit') })),
    };
  }
  const c = summary.counts;
  const known = c.supported + c.ending + c.ended + c.unknown;
  const parts: string[] = [];
  const figures: AssistantFigure[] = [];
  if (known > 0) {
    parts.push(
      t('assistant.answer.lifecycleCounts', {
        total: formatNumber(locale, known),
        ended: formatNumber(locale, c.ended),
        ending: formatNumber(locale, c.ending),
        days: formatNumber(locale, summary.endingDays),
        supported: formatNumber(locale, c.supported),
        unknown: formatNumber(locale, c.unknown),
      }),
    );
    figures.push(
      { label: t('lifecycle.state.ended'), value: c.ended, unit: '' },
      { label: t('lifecycle.state.ending'), value: c.ending, unit: '' },
      { label: t('lifecycle.state.supported'), value: c.supported, unit: '' },
    );
    const ended = summary.releases.filter((l) => l.state === 'ended');
    const ending = summary.releases.filter((l) => l.state === 'ending');
    if (summary.state !== 'ending' && ended.length > 0)
      parts.push(
        t('assistant.answer.lifecycleEndedList', {
          items: listItems(t, ended.map((l) => lifecycleItem(t, locale, l)), topN),
        }),
      );
    if (summary.state !== 'ended' && ending.length > 0)
      parts.push(
        t('assistant.answer.lifecycleEndingList', {
          items: listItems(t, ending.map((l) => lifecycleItem(t, locale, l)), topN),
        }),
      );
    if ((summary.state === 'ended' && ended.length === 0) || (summary.state === 'ending' && ending.length === 0))
      parts.push(
        t(summary.state === 'ended' ? 'assistant.answer.lifecycleNoneEnded' : 'assistant.answer.lifecycleNoneEnding', {
          days: formatNumber(locale, summary.endingDays),
        }),
      );
  }
  if (summary.hardwareAssets > 0) {
    const dated = summary.hardware.filter((l) => l.endOfSupport !== null && (summary.state === null || l.state === summary.state));
    parts.push(
      summary.hardwareDated === 0
        ? t('assistant.answer.lifecycleHardwareNoDates', { assets: formatNumber(locale, summary.hardwareAssets) })
        : t('assistant.answer.lifecycleHardware', {
            dated: formatNumber(locale, summary.hardwareDated),
            assets: formatNumber(locale, summary.hardwareAssets),
            items:
              dated.length === 0
                ? t('assistant.answer.lifecycleHardwareNoneInState')
                : listItems(t, dated.map((l) => lifecycleItem(t, locale, l)), topN),
          }),
    );
  }
  return { text: parts.length === 0 ? t('assistant.answer.lifecycleNone') : parts.join(' '), figures };
}

function severityLabel(t: Translate, severity: string, locale: Locale): string {
  return keyOr('vulnerabilities.severity.' + severity, severity, t).toLocaleLowerCase(locale);
}

function vulnerabilityItem(t: Translate, locale: Locale, l: VulnerabilityLine): string {
  return t(l.exploited ? 'assistant.answer.vulnerabilityItemExploited' : 'assistant.answer.vulnerabilityItem', {
    cve: l.cveId,
    severity: severityLabel(t, l.severity, locale),
    cvss: formatNumber(locale, l.cvss),
    hosts: formatNumber(locale, l.hosts),
  });
}

/** ADR-084 — vulnerabilities across the estate (by severity, worst first) or those affecting one CI. */
function composeVulnerabilities(
  summary: Extract<Summary, { kind: 'vulnerabilities' }>,
  t: Translate,
  locale: Locale,
  topN: number,
): Composed {
  const figures: AssistantFigure[] = [
    { label: t('assistant.answer.vulnerabilitiesLabel'), value: summary.total, unit: '' },
    { label: t('assistant.answer.exploitedLabel'), value: summary.exploitedCount, unit: '' },
  ];
  const items = listItems(t, summary.lines.map((l) => vulnerabilityItem(t, locale, l)), topN);
  if (summary.ci !== null)
    return {
      text:
        summary.total === 0
          ? t('assistant.answer.vulnerabilitiesOfNone', { ci: summary.ci.name })
          : t('assistant.answer.vulnerabilitiesOf', {
              ci: summary.ci.name,
              count: formatNumber(locale, summary.total),
              exploited: formatNumber(locale, summary.exploitedCount),
              items,
            }),
      figures,
    };
  const filter = [
    ...(summary.severity === null ? [] : [severityLabel(t, summary.severity, locale)]),
    ...(summary.exploited ? [t('assistant.answer.exploitedFilter')] : []),
  ].join(t('assistant.answer.separator'));
  if (summary.total === 0)
    return {
      text: filter === '' ? t('assistant.answer.vulnerabilitiesNone') : t('assistant.answer.vulnerabilitiesNoneMatch', { filter }),
      figures,
    };
  const head =
    filter === ''
      ? t('assistant.answer.vulnerabilitiesAll', {
          count: formatNumber(locale, summary.total),
          exploited: formatNumber(locale, summary.exploitedCount),
          items: listItems(
            t,
            summary.bySeverity.map((s) =>
              t('assistant.answer.groupItem', {
                label: severityLabel(t, s.severity, locale),
                count: formatNumber(locale, s.count),
              }),
            ),
            topN,
          ),
        })
      : summary.exploited
        ? // Every CVE listed is exploited: "39 are known to be exploited; 39 of them are" says it twice.
          t('assistant.answer.vulnerabilitiesFilteredOnly', { count: formatNumber(locale, summary.total), filter })
        : t('assistant.answer.vulnerabilitiesFiltered', {
            count: formatNumber(locale, summary.total),
            filter,
            exploited: formatNumber(locale, summary.exploitedCount),
          });
  return { text: head + ' ' + t('assistant.answer.vulnerabilitiesWorst', { items }), figures };
}

/** ADR-084 — one CVE: severity, what it affects and the business services it reaches. */
function composeCve(summary: Extract<Summary, { kind: 'cve' }>, t: Translate, locale: Locale, topN: number): Composed {
  const l = summary.line;
  const parts = [
    t(l.exploited ? 'assistant.answer.cveExploited' : 'assistant.answer.cve', {
      cve: l.cveId,
      severity: severityLabel(t, l.severity, locale),
      cvss: formatNumber(locale, l.cvss),
      title: summary.title,
    }),
    summary.software.length === 0
      ? t('assistant.answer.cveNoSoftware')
      : t('assistant.answer.cveAffects', {
          software: listItems(t, summary.software, topN),
          hosts: formatNumber(locale, l.hosts),
        }),
    summary.patchAvailable
      ? summary.fixedIn === null
        ? t('assistant.answer.cvePatch')
        : t('assistant.answer.cveFixedIn', { version: summary.fixedIn })
      : t('assistant.answer.cveNoPatch'),
    summary.services.length === 0
      ? t('assistant.answer.cveNoServices')
      : t(summary.truncated ? 'assistant.answer.cveServicesPartial' : 'assistant.answer.cveServices', {
          count: formatNumber(locale, summary.services.length),
          items: listItems(
            t,
            summary.services.map((s) =>
              t('assistant.answer.impactItem', { name: s.name, predicted: predictedLabel(t, s.predicted) }),
            ),
            topN,
          ),
        }),
  ];
  return {
    text: parts.join(' '),
    figures: [
      { label: t('assistant.answer.cvssLabel'), value: l.cvss, unit: '' },
      { label: typeLabel(t, 'host'), value: l.hosts, unit: '' },
      { label: typeLabel(t, 'business_service'), value: summary.services.length, unit: '' },
    ],
  };
}

function warrantyItem(t: Translate, locale: Locale, l: WarrantyLine): string {
  return t('assistant.answer.warrantyItem', { name: l.name, date: l.endsAt === null ? '' : formatDate(locale, l.endsAt) });
}

/** ADR-084 — warranties: named CIs' cover, or the register's expired and expiring counts with the nearest dates. */
function composeWarranty(
  summary: Extract<Summary, { kind: 'warranty' }>,
  t: Translate,
  locale: Locale,
  topN: number,
): Composed {
  if (summary.named)
    return {
      text: summary.lines
        .map((l) => {
          if (l.endsAt === null || l.daysLeft === null) return t('assistant.answer.warrantyNoneFor', { name: l.name });
          const params = {
            name: l.name,
            provider: l.provider ?? t('assistant.answer.notSet'),
            level: l.level === null ? '' : t('assistant.answer.warrantyLevel', { level: l.level }),
            date: formatDate(locale, l.endsAt),
            when: daysPhrase(t, locale, l.daysLeft),
          };
          return t(l.daysLeft < 0 ? 'assistant.answer.warrantyEnded' : 'assistant.answer.warrantyEnds', params);
        })
        .join(' '),
      figures: summary.lines
        .filter((l) => l.daysLeft !== null)
        .map((l) => ({ label: l.name, value: l.daysLeft ?? 0, unit: t('assistant.answer.daysUnit') })),
    };
  const scope = summary.type === null ? '' : t('assistant.answer.warrantyScope', { subject: typeLabel(t, summary.type) });
  const days = formatNumber(locale, summary.days);
  const figures: AssistantFigure[] = [
    { label: t('assistant.answer.warrantyCoveredLabel'), value: summary.covered, unit: '' },
    { label: t('assistant.answer.warrantyExpiredLabel'), value: summary.expired, unit: '' },
    { label: t('assistant.answer.warrantyExpiringLabel', { days }), value: summary.expiring, unit: '' },
  ];
  if (summary.covered === 0)
    return {
      text: t('assistant.answer.warrantyNone', { scope, uncovered: formatNumber(locale, summary.uncovered) }),
      figures: [],
    };
  const parts = [
    t('assistant.answer.warrantyCounts', {
      covered: formatNumber(locale, summary.covered),
      expired: formatNumber(locale, summary.expired),
      expiring: formatNumber(locale, summary.expiring),
      days,
      scope,
    }),
  ];
  if (summary.lines.length > 0)
    parts.push(
      t(summary.state === 'expired' ? 'assistant.answer.warrantyExpiredList' : 'assistant.answer.warrantyExpiringList', {
        items: listItems(t, summary.lines.map((l) => warrantyItem(t, locale, l)), topN),
      }),
    );
  else if (summary.state !== 'expired')
    parts.push(t('assistant.answer.warrantyNoneExpiring', { days }));
  if (summary.uncovered > 0)
    parts.push(t('assistant.answer.warrantyUncovered', { count: formatNumber(locale, summary.uncovered) }));
  return { text: parts.join(' '), figures };
}

/** ADR-084 — a CI's record: what it is, where it sits in the model, its key attributes and how connected it is. */
function composeRecord(summary: Extract<Summary, { kind: 'record' }>, t: Translate, locale: Locale): Composed {
  const parts = [
    t('assistant.answer.record', {
      name: summary.name,
      code: summary.code,
      type: typeLabel(t, summary.type),
      layer: keyOr('layer.' + summary.layer, summary.layer, t),
      lifecycle: keyOr('lifecycle.' + summary.lifecycle, summary.lifecycle, t).toLocaleLowerCase(locale),
      health: healthLabel(t, summary.health, locale),
    }),
  ];
  if (summary.attributes.length > 0)
    parts.push(
      t('assistant.answer.recordAttributes', {
        items: summary.attributes
          .map((a) => t('assistant.answer.attributeItem', { label: attributeLabel(t, a.family), value: a.value }))
          .join(t('assistant.answer.separator')),
      }),
    );
  parts.push(
    t('assistant.answer.recordRelationships', {
      count: formatNumber(locale, summary.relationships),
      at: formatDate(locale, summary.observedAt),
    }),
  );
  return {
    text: parts.join(' '),
    figures: [{ label: t('assistant.answer.relationshipsLabel'), value: summary.relationships, unit: '' }],
  };
}

/** ADR-084 — power summed over the PDUs inside a container, or the containers ranked by that sum. */
function composePower(summary: Extract<Summary, { kind: 'power' }>, t: Translate, locale: Locale, topN: number): Composed {
  const subject = typeLabel(t, summary.type);
  const unit = summary.unit;
  const asOf = summary.asOf === null ? '' : formatDate(locale, summary.asOf);
  if (summary.ci !== null) {
    if (summary.value === null)
      return {
        text: t('assistant.answer.powerNoneIn', { ci: summary.ci.name, pdus: formatNumber(locale, summary.pdus) }),
        figures: [],
      };
    return {
      text: t('assistant.answer.powerOf', {
        ci: summary.ci.name,
        value: formatNumber(locale, summary.value) + unitSuffix(unit),
        sampled: formatNumber(locale, summary.sampled),
        pdus: formatNumber(locale, summary.pdus),
        asOf,
      }),
      figures: [
        { label: summary.ci.name, value: summary.value, unit },
        { label: typeLabel(t, 'pdu'), value: summary.sampled, unit: '' },
      ],
    };
  }
  if (summary.value === null || summary.ranked.length === 0)
    return { text: t('assistant.answer.powerNone', { subject }), figures: [] };
  const items = listItems(
    t,
    summary.ranked.map((r) =>
      t('assistant.answer.rankedItem', { name: r.name, value: formatNumber(locale, r.value) + unitSuffix(unit) }),
    ),
    topN,
  );
  const count = formatNumber(locale, summary.ranked.length);
  const key =
    summary.aggregate === 'max'
      ? 'assistant.answer.powerTop'
      : summary.aggregate === 'min'
        ? 'assistant.answer.powerBottom'
        : summary.aggregate === 'sum'
          ? 'assistant.answer.powerTotal'
          : 'assistant.answer.powerAverage';
  return {
    text: t(key, {
      subject,
      count,
      value: formatNumber(locale, summary.value) + unitSuffix(unit),
      sampled: formatNumber(locale, summary.sampled),
      items,
      asOf,
    }),
    figures: [
      { label: aggregateLabel(t, summary.aggregate) + ' ' + metricLabel(t, summary.metric), value: summary.value, unit },
      { label: subject, value: summary.ranked.length, unit: '' },
    ],
  };
}

/** A health state in the answer's language, in lower case: it sits inside a sentence ("are down"). */
function healthLabel(t: Translate, health: string, locale: Locale): string {
  return keyOr('health.' + health, health, t).toLocaleLowerCase(locale);
}

/** ADR-082 — named CIs' live health, a type's CIs in one state, or a type counted by state. */
function composeHealth(
  summary: Extract<Summary, { kind: 'health' }>,
  t: Translate,
  locale: Locale,
  topN: number,
): Composed {
  const subject = typeLabel(t, summary.type ?? 'business_service');
  if (summary.state === null && summary.lines.length > 0)
    return {
      text: summary.lines
        .map((l) =>
          l.health === 'unknown'
            ? t('assistant.answer.healthUnknown', { name: l.name })
            : t('assistant.answer.healthOf', { name: l.name, state: healthLabel(t, l.health, locale) }),
        )
        .join(' '),
      figures: [],
    };
  if (summary.state !== null) {
    const state = healthLabel(t, summary.state, locale);
    if (summary.total === 0)
      return {
        text: t('assistant.answer.healthNone', { subject, state }),
        figures: [{ label: subject, value: 0, unit: '' }],
      };
    return {
      text: t('assistant.answer.healthList', {
        count: formatNumber(locale, summary.total),
        subject,
        state,
        items: listItems(
          t,
          summary.lines.map((l) => l.name),
          topN,
        ),
      }),
      figures: [{ label: subject, value: summary.total, unit: '' }],
    };
  }
  const items = listItems(
    t,
    summary.counts.map((c) =>
      t('assistant.answer.groupItem', {
        label: healthLabel(t, c.health, locale),
        count: formatNumber(locale, c.count),
      }),
    ),
    topN,
  );
  return {
    text: t('assistant.answer.healthCounts', { count: formatNumber(locale, summary.total), subject, items }),
    figures: [
      { label: subject, value: summary.total, unit: '' },
      ...summary.counts.map((c) => ({ label: healthLabel(t, c.health, locale), value: c.count, unit: '' })),
    ],
  };
}

function periodLabel(t: Translate, granularity: 'month' | 'quarter' | 'year', back: number): string {
  const when = back === 0 ? t('assistant.period.current') : t('assistant.period.previous');
  return t(`assistant.period.${granularity}`, { when });
}

/** "the last 7 days", "the last 36 hours", or "the 30 days ending <date>" when the window does not reach now. */
function windowLabel(t: Translate, locale: Locale, hours: number, to: string): string {
  const days = hours / TIME.hoursPerDay;
  const endsNow = Date.now() - new Date(to).getTime() < TIME.msPerDay;
  if (!endsNow)
    return t('assistant.range.ending', {
      count: formatNumber(locale, Math.round(days)),
      to: formatDate(locale, to),
    });
  return Number.isInteger(days) && days >= 1
    ? t('assistant.range.days', { count: formatNumber(locale, days) })
    : t('assistant.range.hours', { count: formatNumber(locale, hours) });
}

/** "; "-joined items with "and N more" after the first topN. */
export function listItems(t: Translate, items: readonly string[], topN: number = ASSISTANT.topN): string {
  const shown = items.slice(0, topN);
  const more = items.length - shown.length;
  const joined = shown.join(t('assistant.answer.separator'));
  return more > 0
    ? joined + t('assistant.answer.separator') + t('assistant.answer.more', { count: more })
    : joined;
}

function scopeOf(t: Translate, filters: readonly string[]): string {
  return filters.length === 0 ? '' : t('assistant.answer.scope', { filters: filters.join(', ') });
}

function unitSuffix(unit: string): string {
  return unit === '' ? '' : unit === '%' ? '%' : ' ' + unit;
}

/** A group's label; items with no value for the grouping ("no site") form a group of their own, named so. */
function groupLabel(t: Translate, label: string): string {
  return label.trim() === '' ? t('assistant.answer.notSet') : label;
}

function groupItems(
  t: Translate,
  locale: Locale,
  groups: readonly GroupCount[],
  unit: string,
  topN: number,
): string {
  return listItems(
    t,
    groups.map((g) =>
      g.value === null
        ? t('assistant.answer.groupItem', {
            label: groupLabel(t, g.label),
            count: formatNumber(locale, g.count),
          })
        : t('assistant.answer.groupValueItem', {
            label: groupLabel(t, g.label),
            value: formatNumber(locale, g.value) + unitSuffix(unit),
            count: formatNumber(locale, g.count),
          }),
    ),
    topN,
  );
}

function availabilityLine(t: Translate, locale: Locale, line: AvailabilityLine): string {
  // A period with no health history is not measured: no percentage, no downtime, and the target is neither met nor
  // missed.
  const target =
    line.targetPercent === null
      ? t('assistant.answer.noTarget')
      : line.met === null
        ? t('assistant.answer.targetOnly', { target: formatNumber(locale, line.targetPercent) })
        : line.met
          ? t('assistant.answer.met', { target: formatNumber(locale, line.targetPercent) })
          : t('assistant.answer.notMet', { target: formatNumber(locale, line.targetPercent) });
  if (line.availabilityPercent === null)
    return t('assistant.answer.availabilityItemUnmeasured', { service: line.name, target });
  const percent = formatNumber(locale, line.availabilityPercent) + '%';
  return t('assistant.answer.availabilityItem', {
    service: line.name,
    percent,
    down: formatNumber(locale, line.downtimeMinutes),
    target,
  });
}

/** REQ-AI-006: how one anomaly finding reads in an answer, by rule; the facts fill the template. */
const ANOMALY_ITEM = {
  ip_conflict: 'assistant.answer.anomalyItem.ip_conflict',
  unmanaged_device_in_datacenter: 'assistant.answer.anomalyItem.unmanaged_device_in_datacenter',
  flapping_service: 'assistant.answer.anomalyItem.flapping_service',
} as const satisfies Record<AnomalyRule, MessageKey>;

/** Words one skill summary, with its figures. */
export function composeSummary(
  summary: Summary,
  t: Translate,
  locale: Locale,
  topN: number = ASSISTANT.topN,
): Composed {
  switch (summary.kind) {
    case 'count': {
      const subject = typeLabel(t, summary.type);
      return {
        text: t('assistant.answer.count', {
          count: formatNumber(locale, summary.count),
          subject,
          scope: scopeOf(t, summary.filters),
        }),
        figures: [{ label: subject, value: summary.count, unit: '' }],
      };
    }
    case 'groups': {
      const subject = typeLabel(t, summary.type);
      const dimension =
        summary.dimension.kind === 'attribute'
          ? attributeLabel(t, summary.dimension.family)
          : typeLabel(t, summary.dimension.type);
      const unit = summary.unit;
      const figures: AssistantFigure[] = [
        { label: subject, value: summary.total, unit: '' },
        ...summary.groups.slice(0, topN).map((g) => ({
          label: groupLabel(t, g.label),
          value: g.value ?? g.count,
          unit: g.value === null ? '' : unit,
        })),
      ];
      return {
        text: t('assistant.answer.groups', {
          subject,
          dimension,
          total: formatNumber(locale, summary.total),
          groups: formatNumber(locale, summary.groups.length),
          items: groupItems(t, locale, summary.groups, unit, topN),
          scope: scopeOf(t, summary.filters),
        }),
        figures,
      };
    }
    case 'aggregate': {
      const subject = typeLabel(t, summary.type);
      const attribute = attributeLabel(t, summary.family);
      return {
        text: t('assistant.answer.aggregate', {
          aggregate: aggregateLabel(t, summary.aggregate),
          attribute,
          subject,
          value: formatNumber(locale, summary.value) + unitSuffix(summary.unit),
          count: formatNumber(locale, summary.count),
          scope: scopeOf(t, summary.filters),
        }),
        figures: [
          {
            label: aggregateLabel(t, summary.aggregate) + ' ' + attribute,
            value: summary.value,
            unit: summary.unit,
          },
          { label: subject, value: summary.count, unit: '' },
        ],
      };
    }
    case 'density': {
      const subject = typeLabel(t, summary.type);
      const counterpart = typeLabel(t, summary.counterpart);
      // No relationship joins the two types ("hosts per vulnerability"): said, never "0 for each of 0".
      if (summary.groups === 0)
        return { text: t('assistant.answer.densityNone', { subject, counterpart }), figures: [] };
      // A ranking question leads with the groups holding the most, then the spread.
      const top =
        summary.top.length === 0
          ? ''
          : t('assistant.answer.densityTop', {
              counterpart,
              subject,
              items: listItems(
                t,
                summary.top.map((g) =>
                  t('assistant.answer.groupItem', { label: g.name, count: formatNumber(locale, g.count) }),
                ),
                topN,
              ),
            }) + ' ';
      return {
        text:
          top +
          t('assistant.answer.density', {
            value: formatNumber(locale, summary.avg),
            subject,
            counterpart,
            groups: formatNumber(locale, summary.groups),
            max: formatNumber(locale, summary.max),
            total: formatNumber(locale, summary.total),
            scope: scopeOf(t, summary.filters),
          }),
        figures: [
          { label: t('assistant.answer.perLabel', { subject, counterpart }), value: summary.avg, unit: '' },
          { label: counterpart, value: summary.groups, unit: '' },
          { label: subject, value: summary.total, unit: '' },
        ],
      };
    }
    case 'measurement': {
      const metric = metricLabel(t, summary.metric);
      const subject = typeLabel(t, summary.type);
      const unit = MEASUREMENTS[summary.metric].unit;
      if (summary.count === 0 || (summary.value === null && summary.ranked.length === 0))
        return { text: t('assistant.answer.measurementNone', { metric, subject }), figures: [] };
      const asOf = summary.asOf === null ? '' : formatDate(locale, summary.asOf);
      if (summary.aggregate === 'max' || summary.aggregate === 'min') {
        const items = listItems(
          t,
          summary.ranked.map((r) =>
            t('assistant.answer.rankedItem', {
              name: r.name,
              value: formatNumber(locale, r.value) + unitSuffix(unit),
            }),
          ),
          topN,
        );
        return {
          text: t(
            summary.aggregate === 'max'
              ? 'assistant.answer.measurementTop'
              : 'assistant.answer.measurementBottom',
            { metric, subject, count: formatNumber(locale, summary.count), items, asOf },
          ),
          figures: summary.ranked.slice(0, topN).map((r) => ({ label: r.name, value: r.value, unit })),
        };
      }
      const value = summary.value ?? 0;
      return {
        text: t('assistant.answer.measurement', {
          aggregate: aggregateLabel(t, summary.aggregate),
          metric,
          subject,
          count: formatNumber(locale, summary.count),
          value: formatNumber(locale, value) + unitSuffix(unit),
          asOf,
          scope: scopeOf(t, summary.filters),
        }),
        figures: [
          { label: aggregateLabel(t, summary.aggregate) + ' ' + metric, value, unit },
          { label: subject, value: summary.count, unit: '' },
        ],
      };
    }
    case 'series': {
      const metric = metricLabel(t, summary.metric);
      // "for 0 PDUs" says nothing: with no CI contributing, the subject is the type itself.
      const subject =
        summary.ci !== null
          ? summary.ci.name
          : summary.count === 0
            ? typeLabel(t, summary.type)
            : t('assistant.answer.seriesSubject', {
                count: formatNumber(locale, summary.count),
                subject: typeLabel(t, summary.type),
              });
      const window = windowLabel(t, locale, summary.hours, summary.to);
      if (summary.samples === 0 || summary.avg === null)
        return { text: t('assistant.answer.seriesNone', { metric, subject, window }), figures: [] };
      const unit = summary.unit;
      const trend =
        summary.trendPercent === null
          ? t('assistant.answer.trendUnknown')
          : Math.abs(summary.trendPercent) < ASSISTANT.seriesFlatPercent
            ? t('assistant.answer.trendFlat')
            : summary.trendPercent > 0
              ? t('assistant.answer.trendUp', {
                  percent: formatNumber(locale, Math.abs(summary.trendPercent)),
                })
              : t('assistant.answer.trendDown', {
                  percent: formatNumber(locale, Math.abs(summary.trendPercent)),
                });
      const figures: AssistantFigure[] = [
        { label: aggregateLabel(t, 'avg') + ' ' + metric, value: summary.avg, unit },
        { label: t('assistant.answer.minLabel'), value: summary.min ?? summary.avg, unit },
        { label: t('assistant.answer.maxLabel'), value: summary.max ?? summary.avg, unit },
        { label: t('assistant.answer.latestLabel'), value: summary.last ?? summary.avg, unit },
        { label: t('assistant.answer.samplesLabel'), value: summary.samples, unit: '' },
      ];
      return {
        text: t('assistant.answer.series', {
          window,
          metric,
          subject,
          avg: formatNumber(locale, summary.avg) + unitSuffix(unit),
          min: formatNumber(locale, summary.min ?? summary.avg) + unitSuffix(unit),
          max: formatNumber(locale, summary.max ?? summary.avg) + unitSuffix(unit),
          last: formatNumber(locale, summary.last ?? summary.avg) + unitSuffix(unit),
          samples: formatNumber(locale, summary.samples),
          from: formatDate(locale, summary.from),
          to: formatDate(locale, summary.to),
          trend,
        }),
        figures,
      };
    }
    case 'availability': {
      const period = periodLabel(t, summary.granularity, summary.back);
      if (summary.lines.length === 0)
        return { text: t('assistant.answer.availabilityNone', { period }), figures: [] };
      if (summary.lines.length === 1 && summary.lines[0] !== undefined) {
        const line = summary.lines[0];
        return {
          text: t('assistant.answer.availabilityService', {
            period,
            line: availabilityLine(t, locale, line),
          }),
          figures:
            line.availabilityPercent === null
              ? []
              : [
                  { label: line.name, value: line.availabilityPercent, unit: '%' },
                  { label: t('assistant.answer.downtimeLabel'), value: line.downtimeMinutes, unit: 'min' },
                ],
        };
      }
      const worst = [...summary.lines]
        .filter((l) => l.availabilityPercent !== null)
        .sort((a, b) => (a.availabilityPercent ?? 0) - (b.availabilityPercent ?? 0))
        .slice(0, topN);
      return {
        text: t('assistant.answer.availabilityEstate', {
          period,
          services: formatNumber(locale, summary.lines.length),
          percent:
            summary.estatePercent === null
              ? t('assistant.answer.notMeasured')
              : formatNumber(locale, summary.estatePercent) + '%',
          below: formatNumber(locale, summary.belowTarget),
          down: formatNumber(locale, summary.downtimeMinutes),
          items: listItems(
            t,
            worst.map((l) => availabilityLine(t, locale, l)),
            topN,
          ),
        }),
        figures: [
          ...(summary.estatePercent === null
            ? []
            : [
                {
                  label: t('assistant.answer.estateAvailabilityLabel'),
                  value: summary.estatePercent,
                  unit: '%',
                },
              ]),
          { label: t('assistant.answer.belowTargetLabel'), value: summary.belowTarget, unit: '' },
          { label: t('assistant.answer.downtimeLabel'), value: summary.downtimeMinutes, unit: 'min' },
          { label: typeLabel(t, 'business_service'), value: summary.lines.length, unit: '' },
        ],
      };
    }
    case 'incidents': {
      const scope =
        (summary.scopeName === null
          ? ''
          : t('assistant.answer.scopeService', { service: summary.scopeName })) +
        (summary.days === null
          ? ''
          : t('assistant.answer.scopeDays', { days: formatNumber(locale, summary.days) }));
      if (summary.lines.length === 0)
        return {
          text: t(summary.open ? 'assistant.answer.incidentsNone' : 'assistant.answer.closedIncidentsNone', {
            scope,
          }),
          figures: [{ label: t('assistant.answer.incidentsLabel'), value: 0, unit: '' }],
        };
      const items = listItems(
        t,
        summary.lines.map((l) =>
          t('assistant.answer.incidentItem', {
            title: l.title,
            severity: keyOr('services.sla.severity.' + l.severity, l.severity, t),
            state: keyOr('services.incidents.state.' + l.state, l.state, t),
          }),
        ),
        topN,
      );
      return {
        text: t(summary.open ? 'assistant.answer.incidents' : 'assistant.answer.closedIncidents', {
          count: formatNumber(locale, summary.total),
          scope,
          items,
        }),
        figures: [{ label: t('assistant.answer.incidentsLabel'), value: summary.total, unit: '' }],
      };
    }
    case 'anomalies': {
      if (summary.lines.length === 0)
        return {
          text: t('assistant.answer.anomaliesNone'),
          figures: [{ label: t('assistant.answer.anomaliesLabel'), value: 0, unit: '' }],
        };
      const items = listItems(
        t,
        summary.lines.map((l) => t(ANOMALY_ITEM[l.rule], { subject: l.subject, ...l.facts })),
        topN,
      );
      return {
        text: t('assistant.answer.anomalies', { count: formatNumber(locale, summary.lines.length), items }),
        figures: [{ label: t('assistant.answer.anomaliesLabel'), value: summary.lines.length, unit: '' }],
      };
    }
    case 'impact': {
      // ADR-082: what a CI depends on is its dependencies, then the business services among them.
      if (summary.direction === 'downstream' && summary.dependencies.length > 0) {
        const direct = t(summary.rootType === 'business_service' ? 'assistant.answer.serviceParts' : 'assistant.answer.dependsOnItems', {
          ci: summary.root.name,
          count: formatNumber(locale, summary.dependencies.length),
          nodes: formatNumber(locale, summary.nodes),
          items: listItems(
            t,
            summary.dependencies.map((d) => d.name),
            topN,
          ),
        });
        return {
          text:
            summary.services.length === 0
              ? direct
              : direct +
                ' ' +
                t('assistant.answer.dependsOnServices', {
                  count: formatNumber(locale, summary.services.length),
                  items: listItems(
                    t,
                    summary.services.map((s) => s.name),
                    topN,
                  ),
                }),
          figures: [{ label: t('assistant.answer.nodesLabel'), value: summary.nodes, unit: '' }],
        };
      }
      if (summary.services.length === 0)
        return {
          text: t(
            summary.direction === 'upstream'
              ? 'assistant.answer.impactNone'
              : 'assistant.answer.dependsOnNone',
            { ci: summary.root.name },
          ),
          figures: [{ label: t('assistant.answer.nodesLabel'), value: summary.nodes, unit: '' }],
        };
      const items = listItems(
        t,
        summary.services.map((s) =>
          t('assistant.answer.impactItem', { name: s.name, predicted: predictedLabel(t, s.predicted) }),
        ),
        topN,
      );
      return {
        text: t(summary.direction === 'upstream' ? 'assistant.answer.impact' : 'assistant.answer.dependsOn', {
          ci: summary.root.name,
          count: formatNumber(locale, summary.services.length),
          down: formatNumber(locale, summary.down),
          degraded: formatNumber(locale, summary.degraded),
          nodes: formatNumber(locale, summary.nodes),
          items,
        }),
        figures: [
          { label: typeLabel(t, 'business_service'), value: summary.services.length, unit: '' },
          { label: t('assistant.answer.predictedDownLabel'), value: summary.down, unit: '' },
          { label: t('assistant.answer.nodesLabel'), value: summary.nodes, unit: '' },
        ],
      };
    }
    case 'history': {
      if (summary.versions === 0 || summary.latestAt === null)
        return { text: t('assistant.answer.historyNone', { ci: summary.ci.name }), figures: [] };
      return {
        text: t('assistant.answer.history', {
          ci: summary.ci.name,
          versions: formatNumber(locale, summary.versions),
          at: formatDate(locale, summary.latestAt),
          keys:
            summary.changedKeys.length === 0
              ? t('assistant.answer.noAttributeChange')
              : summary.changedKeys.join(', '),
        }),
        figures: [{ label: t('assistant.answer.versionsLabel'), value: summary.versions, unit: '' }],
      };
    }
    case 'howto':
      return { text: t(howtoKey(summary.topic)), figures: [] };
    case 'scenario':
      return composeScenario(summary, t, locale, topN);
    case 'health':
      return composeHealth(summary, t, locale, topN);
    case 'missingAttribute':
      return {
        text: t('assistant.answer.missingAttribute', {
          subject: typeLabel(t, summary.type),
          attribute: attributeLabel(t, summary.family),
        }),
        figures: [],
      };
    case 'graph': {
      if (summary.rows.length === 0) return { text: t('assistant.answer.graphNone'), figures: [] };
      const first = summary.rows[0] ?? {};
      const names = summary.rows
        .map((r) => r['name'] ?? r['s.name'] ?? r['c.name'])
        .filter((v): v is string => typeof v === 'string');
      const count = formatNumber(locale, summary.rows.length);
      if (names.length > 0)
        return {
          text: t('assistant.answer.graphRows', {
            count,
            items: listItems(t, names, ASSISTANT.summaryNames),
          }),
          figures: [{ label: t('assistant.answer.rowsLabel'), value: summary.rows.length, unit: '' }],
        };
      return {
        text: t('assistant.answer.graphColumns', { count, columns: Object.keys(first).join(', ') }),
        figures: [{ label: t('assistant.answer.rowsLabel'), value: summary.rows.length, unit: '' }],
      };
    }
    case 'unresolvedFilter':
      return { text: t('assistant.answer.unresolvedFilter', { value: summary.value }), figures: [] };
    case 'record':
      return composeRecord(summary, t, locale);
    case 'power':
      return composePower(summary, t, locale, topN);
    case 'lifecycle':
      return composeLifecycle(summary, t, locale, topN);
    case 'vulnerabilities':
      return composeVulnerabilities(summary, t, locale, topN);
    case 'cve':
      return composeCve(summary, t, locale, topN);
    case 'warranty':
      return composeWarranty(summary, t, locale, topN);
  }
}

export function howtoKey(topic: HowtoTopic): MessageKey {
  const key = 'assistant.howto.' + topic;
  return isMessageKey(key) ? key : 'assistant.howto.assistant';
}

/**
 * Whether a summary says something beyond "nothing found". An empty answer is one exact sentence already, and a
 * model rewording it has nothing to add and can invert it ("X depends on nothing" for "nothing depends on X").
 */
/**
 * What a rewording of the answer must keep, or null when the answer is not reworded at all. Breakdowns, series, rows,
 * impact lists and briefings stay as composed: a model rewording them drops groups, reorders steps or turns "none"
 * into a statement. The others must keep their subject noun and the names they list.
 */
export function proseRequirements(summary: Summary, t: Translate): string[] | null {
  switch (summary.kind) {
    case 'count':
    case 'aggregate':
      return [typeLabel(t, summary.type)];
    case 'measurement':
      return [typeLabel(t, summary.type), ...summary.ranked.map((r) => r.name)];
    case 'availability':
      return summary.lines.length <= ASSISTANT.topN ? summary.lines.map((l) => l.name) : null;
    case 'incidents':
    case 'anomalies':
      // Lists of titles and findings: a rewording adds seconds on the CPU model and nothing the person needs.
      return null;
    case 'history':
      return [summary.ci.name];
    case 'record':
    case 'power':
    case 'lifecycle':
    case 'vulnerabilities':
    case 'cve':
    case 'warranty':
      // ADR-084: a CI's record, sums with their PDU counts, dated lists, CVE ids and severities; a rewording drops the
      // attributes, counts and dates the answer rests on and adds 4 to 10 seconds on the CPU model.
      return null;
    case 'groups':
    case 'density':
    case 'series':
    case 'impact':
    case 'scenario':
    case 'graph':
    case 'howto':
    case 'unresolvedFilter':
    case 'missingAttribute':
    case 'health':
      return null;
  }
}

export function hasContent(summary: Summary): boolean {
  switch (summary.kind) {
    case 'count':
      return summary.count > 0;
    case 'groups':
      return summary.groups.length > 0;
    case 'aggregate':
      return summary.count > 0;
    case 'density':
      return summary.total > 0;
    case 'measurement':
      return summary.count > 0;
    case 'series':
      return summary.samples > 0;
    case 'availability':
      return summary.lines.length > 0;
    case 'incidents':
      return summary.lines.length > 0;
    case 'anomalies':
      return summary.lines.length > 0;
    case 'impact':
      return summary.services.length > 0;
    case 'history':
      return summary.versions > 1;
    case 'graph':
      return summary.rows.length > 0;
    case 'scenario':
      return summary.roots.length > 0;
    case 'missingAttribute':
      return false;
    case 'health':
      return summary.lines.length > 0 || summary.counts.length > 0;
    case 'record':
      return true;
    case 'power':
      return summary.value !== null;
    case 'lifecycle':
      return summary.releases.length > 0 || summary.hardware.length > 0;
    case 'vulnerabilities':
      return summary.total > 0;
    case 'cve':
      return true;
    case 'warranty':
      return summary.covered > 0 || summary.lines.length > 0;
    case 'howto':
    case 'unresolvedFilter':
      return false;
  }
}

/** Joins the wording of every summary, in plan order; failed steps are worded with their reason. */
export function composeAll(
  summaries: ReadonlyArray<{ summary: Summary | null; error: string | null }>,
  t: Translate,
  locale: Locale,
): Composed {
  const parts: string[] = [];
  const figures: AssistantFigure[] = [];
  for (const s of summaries) {
    if (s.summary !== null) {
      const c = composeSummary(s.summary, t, locale);
      parts.push(c.text);
      figures.push(...c.figures);
    } else if (s.error !== null) {
      // The reason is technical and in English; it stays in the evidence, the answer says it in the person's language.
      parts.push(t('assistant.answer.failed'));
    }
  }
  return { text: parts.length === 0 ? t('assistant.answer.none') : parts.join(' '), figures };
}
