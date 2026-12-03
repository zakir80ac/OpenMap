// T-675 REQ-UI-023 (ADR-080) — Insights+ on the real stack (Superset included), per locale project:
// - the Analytics screen offers every BI dashboard of the contract, the estate dashboard chosen first;
// - choosing each in turn embeds its own Superset dashboard (a distinct embedded id) with a tenant-scoped guest token;
// - inside the frame its charts load, none shows an alert and no chart query fails;
// - the console shows no error card. A screenshot of each locale is taken on the inventory dashboard.
// ADR-086: the walk runs from PUBLIC_CONSOLE_URL and, when set, from PUBLIC_CONSOLE_ALIAS_URL. The alias (127.0.0.1 beside
// localhost) is a different site from PUBLIC_SUPERSET_URL, so the frame gets no Superset session cookie there; chart
// queries must still pass Superset's CSRF check on the guest-token header alone.
import { fileURLToPath } from 'node:url';
import { expect, test, type FrameLocator, type Page } from '@playwright/test';
import { loadEnv } from '@openmap/config';
import { ANALYTICS_DASHBOARDS } from '@openmap/contracts';
import { isLocale, translate, type Locale } from '@openmap/i18n';
import { signIn } from './auth';

const screenshotsDir = fileURLToPath(new URL('./screenshots/', import.meta.url));
const LOAD_MS = 90_000;
const ERROR_ALERT = 'p[role="alert"]';
/** Superset's chart cards, its loading spinner and the alert a failed chart shows, inside the embedded dashboard. */
const CHART = '.dashboard-component-chart-holder';
const LOADING = '[data-test="loading-indicator"], .loading';
/**
 * Superset 4.1 shows a failed chart query ("Unexpected error") as its own alert element with role="alert", not an
 * Ant Design alert; any of them in a chart card fails the walk.
 */
const CHART_ERROR = '.dashboard-component-chart-holder [role="alert"], .dashboard-component-chart-holder .ant-alert';
/** Superset's chart query endpoint; every response from it must succeed, whatever the frame draws. */
const CHART_DATA = '/api/v1/chart/data';
const env = loadEnv();
const origins = [env.PUBLIC_CONSOLE_URL, ...(env.PUBLIC_CONSOLE_ALIAS_URL === undefined ? [] : [env.PUBLIC_CONSOLE_ALIAS_URL])];

async function chartsSettled(frame: FrameLocator): Promise<void> {
  await expect(frame.locator(CHART).first()).toBeVisible({ timeout: LOAD_MS });
  await expect(frame.locator(LOADING)).toHaveCount(0, { timeout: LOAD_MS });
  await expect(frame.locator(CHART_ERROR)).toHaveCount(0);
}

async function walkDashboards(page: Page, origin: string, locale: Locale, shoot: boolean): Promise<void> {
  const t = (key: string): string => translate(locale, key as Parameters<typeof translate>[1]);
  const failedQueries: string[] = [];
  page.on('response', (response) => {
    if (new URL(response.url()).pathname.startsWith(CHART_DATA) && !response.ok()) failedQueries.push(String(response.status()));
  });
  await page.goto(new URL('/' + locale + '/analytics', origin).href);
  await signIn(page, locale);
  // Sign-in must return to the origin being walked, or the cross-site case is never exercised.
  expect(new URL(page.url()).origin, 'signed in on ' + origin).toBe(new URL(origin).origin);
  const group = page.getByRole('radiogroup', { name: t('analytics.dashboards') });
  await expect(group.getByRole('radio')).toHaveCount(ANALYTICS_DASHBOARDS.length, { timeout: LOAD_MS });
  await expect(group.getByRole('radio', { name: t('analytics.dashboard.estate') })).toHaveAttribute('aria-checked', 'true');

  const iframe = page.getByTestId('analytics-mount').locator('iframe');
  const frame = page.frameLocator('[data-testid="analytics-mount"] iframe');
  const seen = new Set<string>();
  for (const id of ANALYTICS_DASHBOARDS) {
    await group.getByRole('radio', { name: t('analytics.dashboard.' + id) }).click();
    await expect(page.getByText(t('analytics.dashboard.' + id + '.description'))).toBeVisible();
    await expect(iframe).toHaveAttribute('src', /\/embedded\//u, { timeout: LOAD_MS });
    const src = (await iframe.getAttribute('src')) ?? '';
    const embedded = /\/embedded\/([^/?]+)/u.exec(src)?.[1] ?? '';
    expect(embedded, origin + ' ' + id).not.toBe('');
    expect(seen.has(embedded), origin + ' ' + id).toBe(false);
    seen.add(embedded);
    await chartsSettled(frame);
    expect(failedQueries, origin + ' ' + id + ': chart queries that failed').toEqual([]);
    if (shoot && id === 'inventory') await page.screenshot({ path: screenshotsDir + 'analytics-inventory-' + locale + '.png', fullPage: true });
  }
  await expect(page.locator(ERROR_ALERT)).toHaveCount(0);
}

test('Insights+: every BI dashboard embeds from Superset with its charts', async ({ browser }, testInfo) => {
  const locale = testInfo.project.name;
  if (!isLocale(locale)) throw new Error('project name must be a locale: ' + locale);
  test.setTimeout(LOAD_MS * (ANALYTICS_DASHBOARDS.length + 1) * origins.length);
  for (const [index, origin] of origins.entries()) {
    // A fresh context per origin: the console's session is per origin, and the alias must sign in on its own.
    const context = await browser.newContext({ baseURL: origin });
    try {
      await walkDashboards(await context.newPage(), origin, locale, index === 0);
    } finally {
      await context.close();
    }
  }
});
