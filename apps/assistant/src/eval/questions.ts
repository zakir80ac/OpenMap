// REQ-AI-007 REQ-AI-008 (ADR-028) — the checked-in evaluation set: the questions Syed raised and the ones every skill must
// answer, in English and Arabic, each with the intent and skill it must resolve to and whether the estate must
// yield a figure. `pnpm --filter @openmap/api test:integration` runs them through the real pipeline against the
// compose stack and fails under ASSISTANT.evalAccuracyMin; the unit tests run the classification half offline.
import type { Locale } from '@openmap/constants';
import type { AssistantIntent, AssistantSkill, CiType } from '@openmap/contracts';

export interface EvalQuestion {
  id: string;
  locale: Locale;
  /** `{name}` is replaced with the name of a current CI of `nameOf` before the question is asked. */
  question: string;
  nameOf: CiType | null;
  expect: {
    intent: AssistantIntent;
    /** The skill the plan must run first, or null when the right answer is a clarifying question. */
    skill: AssistantSkill | null;
    /** The answer must carry at least one figure above zero (the synthetic estate holds the data). */
    figure: boolean;
    /** A fragment the first evidence query must contain (an attribute key, a metric, a relationship). */
    queryMentions: string | null;
    /** REQ-AI-008: further fragments the evidence (query or bound parameters) must carry, such as `"back":1`. */
    mentions?: string[];
  };
}

/** REQ-AI-008 — a multi-turn case: every turn is asked in the same conversation, so the later ones lean on the earlier. */
export interface EvalConversation {
  id: string;
  locale: Locale;
  turns: EvalQuestion[];
}

export const EVAL_QUESTIONS: readonly EvalQuestion[] = [
  {
    id: 'count-hosts',
    locale: 'en',
    question: 'How many hosts are there?',
    nameOf: null,
    expect: { intent: 'count', skill: 'cmdb.attributes', figure: true, queryMentions: 'host' },
  },
  {
    id: 'os-per-server',
    locale: 'en',
    question: 'OS per server average',
    nameOf: null,
    expect: { intent: 'attribute_stats', skill: 'cmdb.attributes', figure: true, queryMentions: 'osName' },
  },
  {
    id: 'vm-density-vmware',
    locale: 'en',
    question: 'How many VMs running per host in VMware',
    nameOf: null,
    expect: { intent: 'count', skill: 'cmdb.attributes', figure: true, queryMentions: 'runs_on' },
  },
  {
    id: 'avg-memory-hosts',
    locale: 'en',
    question: 'What is the average memory of the hosts?',
    nameOf: null,
    expect: { intent: 'attribute_stats', skill: 'cmdb.attributes', figure: true, queryMentions: 'memoryGb' },
  },
  {
    id: 'hosts-per-os',
    locale: 'en',
    question: 'How many hosts run each operating system?',
    nameOf: null,
    expect: { intent: 'count', skill: 'cmdb.attributes', figure: true, queryMentions: 'osName' },
  },
  {
    id: 'hosts-per-site',
    locale: 'en',
    question: 'How many hosts per site?',
    nameOf: null,
    expect: { intent: 'count', skill: 'cmdb.attributes', figure: true, queryMentions: 'site' },
  },
  {
    id: 'vcpus-per-vm',
    locale: 'en',
    question: 'What is the average number of vCPUs per VM?',
    nameOf: null,
    expect: { intent: 'attribute_stats', skill: 'cmdb.attributes', figure: true, queryMentions: 'vcpus' },
  },
  {
    id: 'avg-cpu-hosts',
    locale: 'en',
    question: 'Average CPU utilisation of hosts',
    nameOf: null,
    expect: {
      intent: 'measurement',
      skill: 'metrics.latest',
      figure: true,
      queryMentions: 'host.cpu.utilisation_percent',
    },
  },
  {
    id: 'top-cpu-hosts',
    locale: 'en',
    question: 'Which hosts have the highest CPU utilisation?',
    nameOf: null,
    expect: {
      intent: 'measurement',
      skill: 'metrics.latest',
      figure: true,
      queryMentions: 'host.cpu.utilisation_percent',
    },
  },
  {
    id: 'power-racks',
    locale: 'en',
    question: 'Which PDUs draw the most power?',
    nameOf: null,
    expect: {
      intent: 'measurement',
      skill: 'metrics.latest',
      figure: true,
      queryMentions: 'dcim.power.watts',
    },
  },
  {
    id: 'uptime-month',
    locale: 'en',
    question: 'What is the uptime of business services this month?',
    nameOf: null,
    expect: { intent: 'availability', skill: 'services.availability', figure: true, queryMentions: null },
  },
  {
    id: 'uptime-service',
    locale: 'en',
    question: 'What was the availability of "{name}" last month?',
    nameOf: 'business_service',
    expect: { intent: 'availability', skill: 'services.availability', figure: true, queryMentions: null },
  },
  {
    id: 'anomalies-open',
    locale: 'en',
    question: 'Which anomalies are open?',
    nameOf: null,
    expect: { intent: 'anomalies', skill: 'anomalies', figure: true, queryMentions: null },
  },
  {
    id: 'ip-conflicts',
    locale: 'en',
    question: 'Are there any IP conflicts?',
    nameOf: null,
    // A tenant may well have none: the answer must be grounded in the findings, whatever their count.
    expect: { intent: 'anomalies', skill: 'anomalies', figure: false, queryMentions: null },
  },
  {
    id: 'open-incidents',
    locale: 'en',
    question: 'Which incidents are open?',
    nameOf: null,
    expect: { intent: 'incidents', skill: 'incidents', figure: false, queryMentions: null },
  },
  {
    id: 'impact-host',
    locale: 'en',
    question: 'Which business services depend on the host named {name}?',
    nameOf: 'host',
    expect: { intent: 'impact', skill: 'impact', figure: true, queryMentions: null },
  },
  {
    id: 'impact-no-name',
    locale: 'en',
    question: 'What is affected if it fails?',
    nameOf: null,
    expect: { intent: 'impact', skill: null, figure: false, queryMentions: null },
  },
  {
    id: 'history-host',
    locale: 'en',
    question: 'What changed on the host {name} recently?',
    nameOf: 'host',
    expect: { intent: 'history', skill: 'history', figure: true, queryMentions: null },
  },
  {
    id: 'howto-subnet',
    locale: 'en',
    question: 'How do I add a subnet?',
    nameOf: null,
    expect: { intent: 'howto', skill: 'howto', figure: false, queryMentions: 'ipam' },
  },
  {
    id: 'services-down',
    locale: 'en',
    question: 'Which business services are down?',
    nameOf: null,
    // ADR-082: read from the live health the Services screen shows, not written as Cypher by the model.
    expect: { intent: 'health', skill: 'health', figure: false, queryMentions: 'BusinessService' },
  },
  {
    id: 'racks-most-hosts',
    locale: 'en',
    question: 'Which racks hold the most hosts?',
    nameOf: null,
    // ADR-082: a ranking, counted per rack in Postgres and listed, not written as Cypher by the model.
    expect: { intent: 'count', skill: 'cmdb.attributes', figure: true, queryMentions: 'relationships' },
  },
  {
    id: 'small-talk',
    locale: 'en',
    question: 'hello there',
    nameOf: null,
    expect: { intent: 'unknown', skill: null, figure: false, queryMentions: null },
  },
  {
    id: 'ar-count-hosts',
    locale: 'ar',
    question: 'كم عدد المضيفين؟',
    nameOf: null,
    expect: { intent: 'count', skill: 'cmdb.attributes', figure: true, queryMentions: 'host' },
  },
  {
    id: 'ar-avg-memory',
    locale: 'ar',
    question: 'ما متوسط الذاكرة للمضيفين؟',
    nameOf: null,
    expect: { intent: 'attribute_stats', skill: 'cmdb.attributes', figure: true, queryMentions: 'memoryGb' },
  },
  {
    id: 'ar-vm-density',
    locale: 'ar',
    question: 'كم جهازاً افتراضياً لكل مضيف؟',
    nameOf: null,
    expect: { intent: 'count', skill: 'cmdb.attributes', figure: true, queryMentions: 'runs_on' },
  },
  {
    // REQ-AI-008: a window turns a measurement into a series; the synthetic estate holds one sample per CI at its
    // generation instant, so the right answer here is the series wording with no figure, not an error.
    id: 'cpu-series-host',
    locale: 'en',
    question: 'CPU utilisation of host {name} over the last 7 days',
    nameOf: 'host',
    expect: {
      intent: 'measurement',
      skill: 'metrics.series',
      figure: false,
      queryMentions: 'host.cpu.utilisation_percent',
      mentions: ['"hours":168'],
    },
  },
  {
    id: 'ar-uptime',
    locale: 'ar',
    question: 'ما هو توافر خدمات الأعمال هذا الشهر؟',
    nameOf: null,
    expect: { intent: 'availability', skill: 'services.availability', figure: true, queryMentions: null },
  },
  {
    id: 'ar-anomalies',
    locale: 'ar',
    question: 'ما الحالات الشاذة المفتوحة؟',
    nameOf: null,
    expect: { intent: 'anomalies', skill: 'anomalies', figure: true, queryMentions: null },
  },
  {
    id: 'ar-incidents',
    locale: 'ar',
    question: 'أي الحوادث مفتوحة؟',
    nameOf: null,
    expect: { intent: 'incidents', skill: 'incidents', figure: false, queryMentions: null },
  },
  {
    id: 'ar-howto-subnet',
    locale: 'ar',
    question: 'كيف أضيف شبكة فرعية؟',
    nameOf: null,
    expect: { intent: 'howto', skill: 'howto', figure: false, queryMentions: 'ipam' },
  },
  {
    id: 'ar-avg-cpu',
    locale: 'ar',
    question: 'متوسط استخدام المعالج للمضيفين',
    nameOf: null,
    expect: {
      intent: 'measurement',
      skill: 'metrics.latest',
      figure: true,
      queryMentions: 'host.cpu.utilisation_percent',
    },
  },
  {
    id: 'ar-services-down',
    locale: 'ar',
    question: 'أي خدمات الأعمال معطلة؟',
    nameOf: null,
    // ADR-082: read from the live health the Services screen shows, not written as Cypher by the model.
    expect: { intent: 'health', skill: 'health', figure: false, queryMentions: 'BusinessService' },
  },
  {
    id: 'ar-hosts-per-os',
    locale: 'ar',
    question: 'كم مضيفًا يعمل بكل نظام تشغيل؟',
    nameOf: null,
    expect: { intent: 'count', skill: 'cmdb.attributes', figure: true, queryMentions: 'osName' },
  },
  // ADR-084 — end of support, vulnerabilities, warranties, a CI's record and container power: deterministic skills,
  // in both locales, each read where its screen reads it.
  {
    id: 'eol-ending',
    locale: 'en',
    question: 'Which releases reach end of support soon?',
    nameOf: null,
    expect: { intent: 'end_of_life', skill: 'lifecycle.support', figure: true, queryMentions: 'LifecycleService', mentions: ['"state":"ending"'] },
  },
  {
    id: 'eol-os-ended',
    locale: 'en',
    question: 'Which operating systems are past end of support?',
    nameOf: null,
    expect: { intent: 'end_of_life', skill: 'lifecycle.support', figure: true, queryMentions: 'LifecycleService', mentions: ['"os"'] },
  },
  {
    id: 'ar-eol-ending',
    locale: 'ar',
    question: 'ما الإصدارات التي تقترب من نهاية الدعم؟',
    nameOf: null,
    expect: { intent: 'end_of_life', skill: 'lifecycle.support', figure: true, queryMentions: 'LifecycleService' },
  },
  {
    id: 'eol-of-host',
    locale: 'en',
    question: 'When does support end for host {name}?',
    nameOf: 'host',
    // The first host may run no release the catalogue knows: the answer says so, with no figure.
    expect: { intent: 'end_of_life', skill: 'lifecycle.support', figure: false, queryMentions: 'installed_on' },
  },
  {
    id: 'cves-critical',
    locale: 'en',
    question: 'Which critical vulnerabilities are open?',
    nameOf: null,
    expect: { intent: 'vulnerabilities', skill: 'security.vulnerabilities', figure: true, queryMentions: 'vulnerabilityCounts', mentions: ['"severity":"critical"'] },
  },
  {
    id: 'ar-cves-exploited',
    locale: 'ar',
    question: 'ما الثغرات المعروفة الاستغلال؟',
    nameOf: null,
    expect: { intent: 'vulnerabilities', skill: 'security.vulnerabilities', figure: true, queryMentions: 'vulnerabilityCounts', mentions: ['"exploited":true'] },
  },
  {
    id: 'cve-detail',
    locale: 'en',
    question: 'What do we know about vulnerability {name}?',
    nameOf: 'vulnerability',
    expect: { intent: 'vulnerabilities', skill: 'security.vulnerabilities', figure: true, queryMentions: 'servicesReached' },
  },
  {
    id: 'warranty-expiring',
    locale: 'en',
    question: 'Which warranties expire in the next 30 days?',
    nameOf: null,
    expect: { intent: 'warranty', skill: 'assets.warranty', figure: true, queryMentions: 'asset_records', mentions: ['"days":30'] },
  },
  {
    id: 'ar-warranty-expired',
    locale: 'ar',
    question: 'ما الضمانات المنتهية؟',
    nameOf: null,
    expect: { intent: 'warranty', skill: 'assets.warranty', figure: true, queryMentions: 'asset_records', mentions: ['"state":"expired"'] },
  },
  {
    id: 'warranty-of-host',
    locale: 'en',
    question: 'When does the warranty of host {name} end?',
    nameOf: 'host',
    expect: { intent: 'warranty', skill: 'assets.warranty', figure: true, queryMentions: 'asset_records' },
  },
  {
    id: 'show-host',
    locale: 'en',
    question: 'Show me host {name}',
    nameOf: 'host',
    // ADR-084: the CI's record from the CMDB, not a query written by the model.
    expect: { intent: 'lookup', skill: 'cmdb.lookup', figure: true, queryMentions: 'relationships' },
  },
  {
    id: 'ar-what-is-service',
    locale: 'ar',
    question: 'ما هي {name}؟',
    nameOf: 'business_service',
    expect: { intent: 'lookup', skill: 'cmdb.lookup', figure: true, queryMentions: 'relationships' },
  },
  {
    id: 'power-of-rack',
    locale: 'en',
    question: 'What is the power of rack {name}?',
    nameOf: 'rack',
    // ADR-084: the sum of the PDUs located in the rack.
    expect: { intent: 'measurement', skill: 'metrics.latest', figure: true, queryMentions: 'located_in' },
  },
  {
    id: 'ar-racks-most-power',
    locale: 'ar',
    question: 'أي الرفوف تستهلك أكثر طاقة؟',
    nameOf: null,
    expect: { intent: 'measurement', skill: 'metrics.latest', figure: true, queryMentions: 'located_in' },
  },
];

/**
 * REQ-AI-008 — the multi-turn cases: a follow-up carries only what changed (the period, the subject type, a window)
 * and must be read against the previous turn. The API integration test asks each conversation in order through
 * `askAssistant(question, locale, conversationId)`; the offline unit test resolves them with `resolveFollowUp`.
 */
export const EVAL_CONVERSATIONS: readonly EvalConversation[] = [
  {
    id: 'uptime-then-last-month',
    locale: 'en',
    turns: [
      {
        id: 'uptime-this-month',
        locale: 'en',
        question: 'What is the uptime of business services this month?',
        nameOf: null,
        expect: { intent: 'availability', skill: 'services.availability', figure: true, queryMentions: null },
      },
      {
        id: 'and-last-month',
        locale: 'en',
        question: 'And last month?',
        nameOf: null,
        expect: {
          intent: 'availability',
          skill: 'services.availability',
          figure: true,
          queryMentions: null,
          mentions: ['"back":1'],
        },
      },
    ],
  },
  {
    id: 'memory-then-vms',
    locale: 'en',
    turns: [
      {
        id: 'avg-memory-hosts-first',
        locale: 'en',
        question: 'What is the average memory of the hosts?',
        nameOf: null,
        expect: {
          intent: 'attribute_stats',
          skill: 'cmdb.attributes',
          figure: true,
          queryMentions: 'memoryGb',
        },
      },
      {
        id: 'and-for-vms',
        locale: 'en',
        question: 'And for VMs?',
        nameOf: null,
        expect: {
          intent: 'attribute_stats',
          skill: 'cmdb.attributes',
          figure: true,
          queryMentions: 'memoryGb',
          mentions: ['"vm"'],
        },
      },
    ],
  },
  {
    id: 'ar-uptime-then-last-month',
    locale: 'ar',
    turns: [
      {
        id: 'ar-uptime-first',
        locale: 'ar',
        question: 'ما هو توافر خدمات الأعمال هذا الشهر؟',
        nameOf: null,
        expect: { intent: 'availability', skill: 'services.availability', figure: true, queryMentions: null },
      },
      {
        id: 'ar-and-last-month',
        locale: 'ar',
        question: 'والشهر الماضي؟',
        nameOf: null,
        expect: {
          intent: 'availability',
          skill: 'services.availability',
          figure: true,
          queryMentions: null,
          mentions: ['"back":1'],
        },
      },
    ],
  },
  {
    id: 'cpu-then-window',
    locale: 'en',
    turns: [
      {
        id: 'cpu-of-host',
        locale: 'en',
        question: 'CPU utilisation of host {name}',
        nameOf: 'host',
        expect: {
          intent: 'measurement',
          skill: 'metrics.latest',
          figure: true,
          queryMentions: 'host.cpu.utilisation_percent',
        },
      },
      {
        id: 'and-last-7-days',
        locale: 'en',
        question: 'And over the last 7 days?',
        nameOf: null,
        expect: {
          intent: 'measurement',
          skill: 'metrics.series',
          figure: false,
          queryMentions: 'host.cpu.utilisation_percent',
          mentions: ['"hours":168'],
        },
      },
    ],
  },
];
