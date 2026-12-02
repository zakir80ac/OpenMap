// T-122 REQ-BSM-003 REQ-UI-013 — the what-if model on the real stack, per locale project: pick a component, pick the
// Failed condition, run; the API accepts the scenario (its kind is the condition), the result section shows the
// service totals, the scenario is saved and can be re-run, and no error card appears. Guards the regression where
// every run ended in "Something went wrong" because the console's condition ids were not scenario kinds (ADR-019).
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { isLocale, translate } from '@openmap/i18n';
import { signIn } from './auth';

const screenshotsDir = fileURLToPath(new URL('./screenshots/', import.meta.url));
const MODEL_TIMEOUT_MS = 60_000;

test('a what-if scenario runs end to end and is saved for re-running', async ({ page }, testInfo) => {
  const locale = testInfo.project.name;
  if (!isLocale(locale)) throw new Error('project name must be a locale: ' + locale);
  test.setTimeout(MODEL_TIMEOUT_MS * 3);

  await page.goto('/' + locale + '/impact');
  await signIn(page, locale);
  // A core-banking database component: its application is part of business services in the synthetic estate.
  await page.getByRole('searchbox', { name: translate(locale, 'impact.explorer.search') }).fill('cbs-db');
  const explorer = page.getByRole('list', { name: translate(locale, 'impact.explorer.list') });
  await expect(explorer.getByRole('button', { name: /^cbs-db / }).first()).toBeVisible({ timeout: MODEL_TIMEOUT_MS });
  await explorer.getByRole('button', { name: /^cbs-db / }).first().click();

  const conditions = page.getByRole('radiogroup', { name: translate(locale, 'impact.condition.list') });
  await conditions.getByRole('radio', { name: new RegExp(translate(locale, 'impact.condition.failed.label')) }).click();
  const run = page.getByRole('button', { name: translate(locale, 'impact.run') });
  await expect(run).toBeEnabled();
  await run.click();

  const result = page.getByRole('region', { name: translate(locale, 'impact.step.result') });
  await expect(result).toBeVisible({ timeout: MODEL_TIMEOUT_MS });
  // No error card (the route announcer is an alert too, so match the card by its text).
  await expect(page.getByRole('alert').filter({ hasText: translate(locale, 'common.error') })).toHaveCount(0);
  // The failure propagates through the application to its business services: a non-zero services-down figure.
  await expect(result.getByText(translate(locale, 'impact.result.noServices'))).toHaveCount(0);
  await expect(page.getByText(translate(locale, 'impact.result.noServices'))).toHaveCount(0);
  await expect(page.getByRole('table').getByRole('row').nth(1)).toBeVisible();
  // The run saved its scenario: the saved list offers a re-run.
  await expect(page.getByRole('button', { name: translate(locale, 'impact.saved.run') }).first()).toBeVisible({ timeout: MODEL_TIMEOUT_MS });
  await page.screenshot({ path: screenshotsDir + 'impact-run-' + locale + '.png', fullPage: false });
});

// T-122 REQ-BSM-003 REQ-AI-004 (ADR-082) — a failed database reaches the services through its cluster (it used to reach
// none), the exposure never reads "None per hour", and the assistant's suggestions are its briefing on the run: what
// to restore first, never "I could not find an item named Failed".
test('a failed database reaches its services, and the assistant briefs on the run', async ({ page }, testInfo) => {
  const locale = testInfo.project.name;
  if (!isLocale(locale)) throw new Error('project name must be a locale: ' + locale);
  test.setTimeout(MODEL_TIMEOUT_MS * 3);

  await page.goto('/' + locale + '/impact');
  await signIn(page, locale);
  // The AML database of the synthetic estate: a member of the aml-ryd-ora cluster the AML application depends on.
  const database = 'aml_aml';
  await page.getByRole('searchbox', { name: translate(locale, 'impact.explorer.search') }).fill(database);
  const explorer = page.getByRole('list', { name: translate(locale, 'impact.explorer.list') });
  const item = explorer.getByRole('button', { name: new RegExp('^' + database + ' ') }).first();
  await expect(item).toBeVisible({ timeout: MODEL_TIMEOUT_MS });
  await item.click();
  const conditions = page.getByRole('radiogroup', { name: translate(locale, 'impact.condition.list') });
  await conditions.getByRole('radio', { name: new RegExp(translate(locale, 'impact.condition.failed.label')) }).click();
  await page.getByRole('button', { name: translate(locale, 'impact.run') }).click();

  const result = page.getByRole('region', { name: translate(locale, 'impact.step.result') });
  await expect(result).toBeVisible({ timeout: MODEL_TIMEOUT_MS });
  await expect(page.getByText(translate(locale, 'impact.result.noServices'))).toHaveCount(0);
  await expect(page.getByRole('table').getByRole('row').nth(1)).toBeVisible();
  // Users and revenue the services do not record read as such, never as 0 users and "None" per hour.
  await expect(result).not.toContainText(translate(locale, 'common.none'));

  // The briefing names the database to restore; the clarification about an unknown item never appears.
  const restore = translate(locale, 'assistant.answer.scenarioOnly', { ci: database, items: '' }).split(':')[0] ?? '';
  await expect(page.getByText(restore, { exact: false })).toBeVisible({ timeout: MODEL_TIMEOUT_MS });
  const notFound = translate(locale, 'assistant.clarify.noMatch', { name: '' }).slice(0, 12);
  await expect(page.getByText(notFound, { exact: false })).toHaveCount(0);
  await page.screenshot({ path: screenshotsDir + 'impact-briefing-' + locale + '.png', fullPage: false });
});
