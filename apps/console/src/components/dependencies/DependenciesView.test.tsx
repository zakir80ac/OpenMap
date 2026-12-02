// T-061 REQ-UI-007 REQ-DEP-003 REQ-DEP-005 — DependenciesView renders the toolbar, lane chips, canvas model and impact
// panel from stubbed GraphQL responses in both locales; the Sigma canvas is replaced by a probe that lists the nodes it
// receives, reports the highlight set and relays clicks. Isolation dims everything outside the clicked node's closure;
// the layout toggle writes the mode to the URL; a double-click opens the CI.
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { GRAPH } from '@openmap/constants';
import { CI_LAYERS } from '@openmap/contracts';
import { LOCALES, translate } from '@openmap/i18n';
import type { AnchorHTMLAttributes, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LAYER_VISIBILITY_STORAGE_KEY, allLayersVisible } from '@/hooks/useLayerVisibility';
import { Providers } from '@/providers';
import type { DependencyCanvasProps } from './DependencyCanvas';
import { toAsOf, toLocalInput } from '@/lib/time-travel';
import { DependenciesView } from './DependenciesView';
import { parseDepth } from './params';

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));

vi.mock('next/navigation', () => ({
  useRouter: () => router,
  usePathname: () => '/en/dependencies',
}));

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...rest
  }: AnchorHTMLAttributes<HTMLAnchorElement> & { children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock('./DependencyCanvas', () => ({
  DependencyCanvas: ({
    graph,
    positions,
    lanes,
    label,
    highlight,
    onSelect,
    onOpen,
  }: DependencyCanvasProps) => (
    <div
      role="img"
      aria-label={label}
      data-testid="canvas-probe"
      data-lanes={lanes.map((l) => l.layer).join(',')}
      data-highlight={highlight === undefined ? '' : [...highlight].sort().join(',')}
    >
      {graph.nodes.map((node) => (
        <span
          key={node.id}
          data-testid="probe-node"
          data-x={positions[node.id]?.x}
          data-y={positions[node.id]?.y}
        >
          {node.label}
          <button
            type="button"
            data-testid={'probe-select-' + node.id}
            onClick={() => {
              onSelect(node);
            }}
          />
          <button
            type="button"
            data-testid={'probe-open-' + node.id}
            onClick={() => {
              onOpen(node);
            }}
          />
        </span>
      ))}
    </div>
  ),
}));

function ci(id: string, layer: (typeof CI_LAYERS)[number], type: string, displayName: string) {
  return { id, name: id, displayName, type, layer, health: 'healthy', headlineMetric: { key: 'cpuPercent', label: 'Host load', unit: '%', metric: 'host.cpu.utilisation_percent', value: 12.5, observedAt: '2026-10-22T09:00:00.000Z' } };
}

const impact = {
  root: { ...ci('db-1', 'databases', 'database', 'pg-core-01'), health: 'down' },
  durationMs: 184,
  deferred: false,
  nodes: [
    {
      ci: ci('app-1', 'applications', 'application', 'app-ledger-02'),
      depth: 1,
      predicted: 'degraded',
      path: ['db-1', 'app-1'],
    },
    {
      ci: ci('vm-1', 'virtualization', 'vm', 'vm-ledger'),
      depth: 1,
      predicted: 'down',
      path: ['db-1', 'vm-1'],
    },
    {
      ci: ci('host-1', 'hardware', 'host', 'esx-ryd-07'),
      depth: 2,
      predicted: 'down',
      path: ['db-1', 'vm-1', 'host-1'],
    },
  ],
  services: [
    {
      service: ci('svc-1', 'applications', 'business_service', 'Online banking'),
      tier: 1,
      predicted: 'down',
      path: ['db-1', 'app-1', 'svc-1'],
      usersAffected: 2100000,
      revenueAtRiskPerHour: { amount: 1400000, currency: 'SAR' },
      slaBudgetRemainingMinutes: 4.8,
      recovery: { description: 'promote replica', estimatedMinutes: 1 },
    },
    // ADR-083: a service the What-if engine predicts keeps running (its redundancy covers the loss) is counted apart.
    {
      service: ci('svc-2', 'applications', 'business_service', 'Card payments'),
      tier: 2,
      predicted: 'unaffected',
      path: ['db-1', 'app-1', 'svc-2'],
      usersAffected: 0,
      revenueAtRiskPerHour: null,
      slaBudgetRemainingMinutes: null,
      recovery: null,
    },
  ],
};

const detail = {
  ...impact.root,
  identity: {},
  attributes: {},
  tags: [],
  externalIds: [],
  lifecycle: 'managed',
  userLabel: null,
  source: { collectorId: 'ssh_agentless', nodeId: 'node-1', runId: 'run-1', confidence: 0.98 },
  observedAt: '2026-10-22T09:00:00.000Z',
  validFrom: '2026-03-02T00:00:00.000Z',
  validTo: null,
  relationships: {
    totalCount: 2,
    edges: [
      {
        node: {
          id: 'rel-1',
          type: 'runs_on',
          from: impact.root,
          to: impact.nodes[1]?.ci,
          attributes: {},
          source: { collectorId: 'ssh_agentless', nodeId: 'node-1', runId: 'run-1', confidence: 0.98 },
          validFrom: '2026-03-02T00:00:00.000Z',
          validTo: null,
        },
      },
      // REQ-DEP-002: an edge the reconciler derived from flows, with its evidence.
      {
        node: {
          id: 'rel-2',
          type: 'depends_on',
          from: impact.nodes[1]?.ci,
          to: impact.root,
          attributes: { derivedFrom: 'flows', kind: 'listener', protocol: 'tcp', ports: [5432], flows: 576088, bytes: 32959722744, processes: ['postgres'], lastSeen: '2026-10-01T00:00:00.000Z', confidence: 0.9, ambiguous: false },
          source: { collectorId: 'adm', nodeId: 'reconciler', runId: 'run-2', confidence: 0.9 },
          validFrom: '2026-10-01T00:00:00.000Z',
          validTo: null,
        },
      },
    ],
  },
};

/** ADR-083: when set, the walk comes back deferred (states at risk) and only predictWide returns the engine's states. */
let deferWide = false;

function respond(body: { query: string; variables?: { predictWide?: boolean } }): unknown {
  if (body.query.includes('query Impact(')) {
    if (!deferWide || body.variables?.predictWide === true) return { data: { impact } };
    const atRisk = { ...impact, deferred: true, nodes: impact.nodes.map((n) => ({ ...n, predicted: 'at_risk' })), services: impact.services.map((s) => ({ ...s, predicted: 'at_risk' })) };
    return { data: { impact: atRisk } };
  }
  if (body.query.includes('query CiDetail(')) return { data: { ci: detail } };
  if (body.query.includes('query Search(')) return { data: { search: [] } };
  return { errors: [{ message: 'unexpected operation' }] };
}

beforeEach(() => {
  process.env['NEXT_PUBLIC_API_URL'] = 'http://api.test';
  // The visibility store caches the last raw value in module scope; seed storage so each test starts with every lane shown.
  window.localStorage.setItem(LAYER_VISIBILITY_STORAGE_KEY, JSON.stringify(allLayersVisible()));
  vi.stubGlobal(
    'fetch',
    vi.fn((_url: string, init?: RequestInit) => {
      const raw = typeof init?.body === 'string' ? init.body : '{}';
      const body = JSON.parse(raw) as { query: string; variables?: { predictWide?: boolean } };
      return Promise.resolve(
        new Response(JSON.stringify(respond(body)), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  router.push.mockReset();
  router.replace.mockReset();
  window.localStorage.clear();
  deferWide = false;
});

describe('query-string helpers', () => {
  it('bounds depth by the graph limits and falls back to the default', () => {
    expect(parseDepth(undefined)).toBe(GRAPH.defaultImpactDepth);
    expect(parseDepth('3')).toBe(3);
    expect(parseDepth('0')).toBe(GRAPH.defaultImpactDepth);
    expect(parseDepth(String(GRAPH.maxImpactDepth + 1))).toBe(GRAPH.defaultImpactDepth);
    expect(parseDepth('abc')).toBe(GRAPH.defaultImpactDepth);
  });
  it('round-trips an as-of instant through the datetime-local field', () => {
    const iso = '2026-10-21T08:30:00.000Z';
    const local = toLocalInput(iso);
    expect(local).toHaveLength('YYYY-MM-DDTHH:mm'.length);
    expect(toAsOf(local)).toBe(iso);
    expect(toAsOf('')).toBeUndefined();
    expect(toLocalInput(undefined)).toBe('');
  });
});

describe.each(LOCALES)('DependenciesView in %s', (locale) => {
  it('asks for a focus when no CI is given', () => {
    render(
      <Providers locale={locale}>
        <DependenciesView
          locale={locale}
          ciId={undefined}
          direction="upstream"
          depth={GRAPH.defaultImpactDepth}
          asOf={undefined}
          layout="lane"
        />
      </Providers>,
    );
    expect(screen.getByText(translate(locale, 'dependencies.focus.none'))).toBeTruthy();
    expect(screen.getByRole('toolbar', { name: translate(locale, 'dependencies.toolbar') })).toBeTruthy();
    const lanes = screen.getByRole('group', { name: translate(locale, 'dependencies.lanes.label') });
    expect(within(lanes).getAllByRole('button')).toHaveLength(CI_LAYERS.length);
  });

  it('renders the impact graph, lane model and side panel from the API', async () => {
    render(
      <Providers locale={locale}>
        <DependenciesView
          locale={locale}
          ciId="db-1"
          direction="upstream"
          depth={4}
          asOf={undefined}
          layout="lane"
        />
      </Providers>,
    );
    const probe = await screen.findByTestId('canvas-probe');
    expect(probe.getAttribute('aria-label')).toBe(
      translate(locale, 'dependencies.canvas.label', { name: 'pg-core-01' }),
    );
    expect(probe.getAttribute('data-lanes')).toBe('hardware,virtualization,databases,applications');
    const nodes = within(probe).getAllByTestId('probe-node');
    expect(nodes.map((n) => n.textContent).sort()).toEqual([
      'app-ledger-02',
      'esx-ryd-07',
      'pg-core-01',
      'vm-ledger',
    ]);
    const root = nodes.find((n) => n.textContent === 'pg-core-01');
    expect(root?.getAttribute('data-x')).toBe('0');

    expect(screen.getByText(translate(locale, 'dependencies.focusOn', { name: 'pg-core-01' }))).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Online banking' })).toBeTruthy();
    expect(screen.getByText(translate(locale, 'dependencies.panel.blastRadius'))).toBeTruthy();
    // T-152 REQ-DEP-001 (ADR-083): only what the failure changes is listed; the spared service is counted apart.
    expect(screen.queryByRole('link', { name: 'Card payments' })).toBeNull();
    expect(screen.getByTestId('impact-spared').textContent).toContain(translate(locale, 'dependencies.panel.spared', { count: '' }).split(' ').slice(1, 3).join(' '));
    await waitFor(() => {
      expect(screen.getByText(translate(locale, 'relationship.runs_on'))).toBeTruthy();
    });
    // REQ-DEP-002 (T-151): the edge derived from flows is listed with its evidence, in the root's direction.
    const traffic = screen.getByTestId('observed-traffic');
    expect(within(traffic).getByText(translate(locale, 'dependencies.panel.trafficFrom'))).toBeTruthy();
    expect(within(traffic).getByRole('link', { name: 'vm-ledger' })).toBeTruthy();
    expect(within(traffic).getByText('tcp/5432')).toBeTruthy();
    expect(within(traffic).getByText(translate(locale, 'dependencies.panel.trafficProcess', { process: 'postgres' }))).toBeTruthy();
    expect(within(traffic).getByText(translate(locale, 'dependencies.panel.trafficConfidence', { percent: '90' }))).toBeTruthy();
    expect(within(traffic).queryByText(translate(locale, 'dependencies.panel.trafficAmbiguous'))).toBeNull();
    const depth = screen.getByRole<HTMLSelectElement>('combobox', {
      name: translate(locale, 'dependencies.depth.label'),
    });
    expect(depth.options).toHaveLength(GRAPH.maxImpactDepth);
    expect(depth.value).toBe('4');
  });

  // T-152 REQ-DEP-001 REQ-PERF-002 (ADR-083): a closure too wide for the query budget is drawn first, then the What-if
  // engine's states replace the at-risk ones.
  it('asks again with predictWide when the walk comes back deferred, and shows the predicted states', async () => {
    deferWide = true;
    render(
      <Providers locale={locale}>
        <DependenciesView locale={locale} ciId="db-1" direction="upstream" depth={4} asOf={undefined} layout="lane" />
      </Providers>,
    );
    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'Online banking' })).toBeTruthy();
    });
    const row = screen.getByRole('link', { name: 'Online banking' }).closest('li');
    await waitFor(() => {
      expect(row?.textContent).toContain(translate(locale, 'impact.predicted.down'));
    });
    expect(screen.queryByTestId('impact-prediction')).toBeNull();
    const calls = vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { query: string; variables?: { predictWide?: boolean } });
    expect(calls.filter((c) => c.query.includes('query Impact(')).map((c) => c.variables?.predictWide === true)).toEqual([false, true]);
  });

  it('hides a lane and bridges its nodes out of the layout when its chip is toggled', async () => {
    render(
      <Providers locale={locale}>
        <DependenciesView
          locale={locale}
          ciId="db-1"
          direction="upstream"
          depth={4}
          asOf={undefined}
          layout="lane"
        />
      </Providers>,
    );
    await screen.findByTestId('canvas-probe');
    const lanes = screen.getByRole('group', { name: translate(locale, 'dependencies.lanes.label') });
    within(lanes)
      .getByRole('button', { name: translate(locale, 'layer.virtualization') })
      .click();
    await waitFor(() => {
      expect(screen.getByTestId('canvas-probe').getAttribute('data-lanes')).toBe(
        'hardware,databases,applications',
      );
    });
    expect(
      within(lanes).getByRole('button', { name: translate(locale, 'dependencies.lanes.showAll') }),
    ).toBeTruthy();
  });

  it('isolates the blast radius of a clicked node, clears it, and opens a CI on double-click', async () => {
    render(
      <Providers locale={locale}>
        <DependenciesView
          locale={locale}
          ciId="db-1"
          direction="upstream"
          depth={4}
          asOf={undefined}
          layout="lane"
        />
      </Providers>,
    );
    const probe = await screen.findByTestId('canvas-probe');
    expect(probe.getAttribute('data-highlight')).toBe('');
    screen.getByTestId('probe-select-vm-1').click();
    await waitFor(() => {
      expect(screen.getByTestId('canvas-probe').getAttribute('data-highlight')).toBe('db-1,host-1,vm-1');
    });
    expect(
      screen.getByText(translate(locale, 'dependencies.isolate.active', { name: 'vm-ledger', count: '3' })),
    ).toBeTruthy();
    screen.getByRole('button', { name: translate(locale, 'dependencies.isolate.clear') }).click();
    await waitFor(() => {
      expect(screen.getByTestId('canvas-probe').getAttribute('data-highlight')).toBe('');
    });
    screen.getByTestId('probe-select-vm-1').click();
    await waitFor(() => {
      expect(screen.getByTestId('canvas-probe').getAttribute('data-highlight')).toBe('db-1,host-1,vm-1');
    });
    // Clicking the isolated node again releases it.
    screen.getByTestId('probe-select-vm-1').click();
    await waitFor(() => {
      expect(screen.getByTestId('canvas-probe').getAttribute('data-highlight')).toBe('');
    });
    screen.getByTestId('probe-open-host-1').click();
    expect(router.push).toHaveBeenCalledWith('/' + locale + '/cmdb/host-1');
  });

  it('switches between lane and force layouts through the URL', async () => {
    render(
      <Providers locale={locale}>
        <DependenciesView
          locale={locale}
          ciId="db-1"
          direction="upstream"
          depth={4}
          asOf={undefined}
          layout="force"
        />
      </Providers>,
    );
    const probe = await screen.findByTestId('canvas-probe');
    // Force mode reports no lanes.
    expect(probe.getAttribute('data-lanes')).toBe('');
    const group = screen.getByRole('group', { name: translate(locale, 'dependencies.layout.label') });
    expect(
      within(group)
        .getByRole('button', { name: translate(locale, 'dependencies.layout.force') })
        .getAttribute('aria-pressed'),
    ).toBe('true');
    within(group)
      .getByRole('button', { name: translate(locale, 'dependencies.layout.lane') })
      .click();
    expect(router.replace).toHaveBeenCalledWith('/' + locale + '/dependencies?ci=db-1&depth=4');
    within(group)
      .getByRole('button', { name: translate(locale, 'dependencies.layout.force') })
      .click();
    expect(router.replace).toHaveBeenLastCalledWith(
      '/' + locale + '/dependencies?ci=db-1&depth=4&layout=force',
    );
  });
});
