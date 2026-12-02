// T-672 REQ-UI-023 (ADR-080) — Insights+ in en and ar: the Analytics screen offers every BI dashboard of the contract,
// opens the estate dashboard first, and choosing another asks the API for that dashboard's tenant-scoped token and
// embeds its id (the token fetcher then asks for the same dashboard); its description is shown.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ANALYTICS_DASHBOARDS } from '@openmap/contracts';
import { LOCALES, translate, type MessageKey } from '@openmap/i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AuthModule from '@/lib/auth';
import type { AuthValue } from '@/lib/auth';
import { Providers } from '@/providers';
import { AnalyticsView, type EmbedFn } from './AnalyticsView';

const authValue = (): AuthValue =>
  ({ status: 'signed-in', user: { subject: 's1', username: 'an', displayName: 'Analyst', email: 'a@bank.local', tenant: 'default', roles: ['openmap-analyst'] }, reason: undefined, reasonDetail: undefined, can: () => true, getAccessToken: () => 'tok', signIn: () => Promise.resolve(undefined), completeSignIn: () => Promise.resolve('/'), signOut: () => Promise.resolve(undefined) }) as unknown as AuthValue;
vi.mock('@/lib/auth', async (importOriginal) => ({ ...(await importOriginal<typeof AuthModule>()), useAuth: () => authValue(), useCan: () => authValue().can }));

const asked: string[] = [];

beforeEach(() => {
  asked.length = 0;
  process.env['NEXT_PUBLIC_API_URL'] = 'http://api.test';
  vi.stubGlobal(
    'fetch',
    vi.fn((_url: string, init?: RequestInit) => {
      const body = JSON.parse(init?.body as string) as { variables?: { dashboard?: string } };
      const dashboard = body.variables?.dashboard ?? 'estate';
      asked.push(dashboard);
      const payload = { data: { analyticsEmbed: { dashboard, supersetUrl: 'http://superset.test', dashboardId: 'uuid-' + dashboard, token: 'guest-' + dashboard, expiresInSeconds: 300 } } };
      return Promise.resolve(new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } }));
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe.each(LOCALES)('Analytics dashboards (%s)', (locale) => {
  const t = (key: string): string => translate(locale, key as MessageKey);

  it('offers every dashboard and embeds the one chosen with its own token', async () => {
    const ids: string[] = [];
    const tokens: string[] = [];
    const embed = vi.fn(async (params: Parameters<EmbedFn>[0]) => {
      ids.push(params.id);
      tokens.push(await params.fetchGuestToken());
      return { unmount: vi.fn() } as unknown as Awaited<ReturnType<EmbedFn>>;
    }) as unknown as EmbedFn;
    render(
      <Providers locale={locale}>
        <AnalyticsView locale={locale} embed={embed} />
      </Providers>,
    );
    const group = await screen.findByRole('radiogroup', { name: t('analytics.dashboards') });
    for (const id of ANALYTICS_DASHBOARDS) expect(screen.getByRole('radio', { name: t('analytics.dashboard.' + id) })).toBeTruthy();
    expect(group).toBeTruthy();
    await waitFor(() => {
      expect(ids).toEqual(['uuid-estate']);
    });
    expect(screen.getByRole('radio', { name: t('analytics.dashboard.estate') }).getAttribute('aria-checked')).toBe('true');

    fireEvent.click(screen.getByRole('radio', { name: t('analytics.dashboard.capacity') }));
    await waitFor(() => {
      expect(ids).toEqual(['uuid-estate', 'uuid-capacity']);
    });
    expect(tokens).toEqual(['guest-estate', 'guest-capacity']);
    expect(asked).toContain('capacity');
    expect(screen.getByText(t('analytics.dashboard.capacity.description'))).toBeTruthy();
  });
});
