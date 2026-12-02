// T-667 REQ-UI-021 (ADR-078) — standard reports and scheduled exports on the real stack, per locale project:
// - the catalogue lists every standard report; the CI inventory of the synthetic estate is previewed with its rows;
// - the hardware inventory downloads as CSV with every row, its header carrying the report's column keys;
// - an operator schedules a report weekly, runs it now: the run is stored, listed as succeeded and its file downloads;
//   the schedule is deleted again (each locale project uses its own report, so the two never meet);
// - no error card appears.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { REPORT_DEFINITIONS, REPORT_IDS } from '@openmap/contracts';
import { isLocale, translate } from '@openmap/i18n';
import { signIn } from './auth';

const BOM = /^\uFEFF/u;
const screenshotsDir = fileURLToPath(new URL('./screenshots/', import.meta.url));
const LOAD_MS = 60_000;
const ACTION_MS = 30_000;

test('reports preview, download and run on a schedule', async ({ page }, testInfo) => {
  const locale = testInfo.project.name;
  if (!isLocale(locale)) throw new Error('project name must be a locale: ' + locale);
  test.setTimeout(LOAD_MS * 4);
  page.setDefaultTimeout(ACTION_MS);
  const t = (key: string, params?: Record<string, string>): string => translate(locale, key as Parameters<typeof translate>[1], params);
  const scheduled = locale === 'en' ? 'warranty_expiring' : 'end_of_support';

  await page.goto('/' + locale + '/reports');
  await signIn(page, locale);
  const list = page.getByRole('list', { name: t('reports.catalogue') });
  await expect(list.getByRole('button')).toHaveCount(REPORT_IDS.length, { timeout: LOAD_MS });
  const inventory = page.getByRole('table', { name: t('reports.ci_inventory.title') });
  await expect(inventory.getByRole('row').nth(1)).toBeVisible({ timeout: LOAD_MS });
  await expect(inventory.getByRole('cell', { name: 'hardware', exact: true }).first()).toBeVisible();

  await list.getByRole('button', { name: t('reports.hardware_inventory.title') }).click();
  await expect(page.getByRole('table', { name: t('reports.hardware_inventory.title') }).getByRole('row').nth(1)).toBeVisible({ timeout: LOAD_MS });
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: t('reports.download.csv') }).click()]);
  const csv = readFileSync(await download.path(), 'utf8').replace(BOM, '');
  const [header, ...rows] = csv.trim().split('\r\n');
  expect(header).toBe(REPORT_DEFINITIONS.hardware_inventory.columns.map((c) => c.key).join(','));
  expect(rows.length).toBeGreaterThan(0);

  await list.getByRole('button', { name: t('reports.' + scheduled + '.title') }).click();
  await expect(page.getByRole('table', { name: t('reports.' + scheduled + '.title') }).or(page.getByText(t('reports.preview.empty')))).toBeVisible({ timeout: LOAD_MS });
  const schedules = page.getByRole('table', { name: t('reports.schedules.title') });
  const remove = page.getByRole('button', { name: t('reports.schedules.deleteOf', { report: t('reports.' + scheduled + '.title') }) });
  await expect(schedules.or(page.getByText(t('reports.schedules.empty')))).toBeVisible({ timeout: LOAD_MS });
  for (let left = await remove.count(); left > 0; left -= 1) {
    await remove.first().click();
    await expect(remove).toHaveCount(left - 1, { timeout: ACTION_MS });
  }

  const form = page.getByRole('form', { name: t('reports.schedule.form') });
  await form.getByRole('combobox', { name: t('reports.schedule.cadence') }).selectOption('weekly');
  await form.getByRole('combobox', { name: t('reports.schedule.dayOfWeek') }).selectOption('3');
  await form.getByRole('button', { name: t('reports.schedule.save') }).click();
  await expect(remove).toHaveCount(1, { timeout: ACTION_MS });
  const row = schedules.getByRole('row').filter({ has: remove });
  await expect(row.getByText(t('reports.cadenceText.weekly', { day: t('reports.weekday.3'), hour: '06:00' }))).toBeVisible();

  await row.getByRole('button', { name: t('reports.schedules.runNowOf', { report: t('reports.' + scheduled + '.title') }) }).click();
  await expect(row.getByText(t('reports.status.succeeded'))).toBeVisible({ timeout: LOAD_MS });
  const runs = page.getByRole('table', { name: t('reports.runs.title') });
  const run = runs.getByRole('row').filter({ hasText: t('reports.' + scheduled + '.title') }).first();
  await expect(run.getByText(t('reports.status.succeeded'))).toBeVisible();
  const [stored] = await Promise.all([page.waitForEvent('download'), run.getByRole('button').click()]);
  const storedCsv = readFileSync(await stored.path(), 'utf8').replace(BOM, '');
  expect(storedCsv.split('\r\n')[0]).toBe(REPORT_DEFINITIONS[scheduled].columns.map((c) => c.key).join(','));

  await expect(page.getByRole('alert').filter({ hasText: t('common.error') })).toHaveCount(0);
  await page.screenshot({ path: screenshotsDir + 'reports-' + locale + '.png', fullPage: true });
  await remove.click();
  await expect(remove).toHaveCount(0, { timeout: ACTION_MS });
});
