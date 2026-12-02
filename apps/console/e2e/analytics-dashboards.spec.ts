// T-675 REQ-UI-023 (ADR-080) — Insights+ on the real stack (Superset included), per locale project:
// - the Analytics screen offers every BI dashboard of the contract, the estate dashboard chosen first;
// - choosing each in turn embeds its own Superset dashboard (a distinct embedded id) with a tenant-scoped guest token;
// - inside the frame its charts load and none shows an error;
// - the console shows no error card. A screenshot of each locale is taken on the inventory dashboard.
import { fileURLToPath } from 'node:url';
import { expect, test, type FrameLocator } from '@playwright/test';
import { ANALYTICS_DASHBOARDS } from '@openmap/contracts';
import { isLocale, translate } from '@openmap/i18n';
import { signIn } from './auth';

const screenshotsDir = fileURLToPath(new URL('./screenshots/', import.meta.url));
const LOAD_MS = 90_000;
const ERROR_ALERT = 'p[role="alert"]';
/** Superset's chart cards, its loading spinner and the alert a failed chart shows, inside the embedded dashboard. */
const CHART = '.dashboard-component-chart-holder';
const LOADING = '[data-test="loading-indicator"], .loading';
const CHART_ERROR = '.dashboard-component-chart-holder .ant-alert-error, .dashboard-component-chart-holder .alert-danger';

async function chartsSettled(frame: FrameLocator): Promise<void> {
  await expect(frame.locator(CHART).first()).toBeVisible({ timeout: LOAD_MS });
  await expect(frame.locator(LOADING)).toHaveCount(0, { timeout: LOAD_MS });
  await expect(frame.locator(CHART_ERROR)).toHaveCount(0);
}

test('Insights+: every BI dashboard embeds from Superset with its charts', async ({ page }, testInfo) => {
  const locale = testInfo.project.name;
  if (!isLocale(locale)) throw new Error('project name must be a locale: ' + locale);
  test.setTimeout(LOAD_MS * (ANALYTICS_DASHBOARDS.length + 1));
  const t = (key: string): string => translate(locale, key as Parameters<typeof translate>[1]);

  await page.goto('/' + locale + '/analytics');
  await signIn(page, locale);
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
    expect(embedded, id).not.toBe('');
    expect(seen.has(embedded), id).toBe(false);
    seen.add(embedded);
    await chartsSettled(frame);
    if (id === 'inventory') await page.screenshot({ path: screenshotsDir + 'analytics-inventory-' + locale + '.png', fullPage: true });
  }
  await expect(page.locator(ERROR_ALERT)).toHaveCount(0);
});
