// T-671 REQ-UI-022 (ADR-079) — DOQL on the real stack, per locale project:
// - the screen lists every view of the contract;
// - a query counting the tenant's CIs by layer runs as the tenant's ClickHouse user and shows its rows; the result
//   downloads as CSV with the column names as its header;
// - a query naming the analytics table itself is refused, and ClickHouse's message is shown;
// - the query is saved by name; REST `POST /api/v1/doql` runs it by that name with the same rows, and refuses a body
//   giving both SQL and a name; the saved query is deleted again from the screen; no error card appears.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page, type Response } from '@playwright/test';
import { loadEnv } from '@openmap/config';
import { DOQL_VIEW_NAMES, type DoqlResult } from '@openmap/contracts';
import { isLocale, translate } from '@openmap/i18n';
import { signIn } from './auth';

const screenshotsDir = fileURLToPath(new URL('./screenshots/', import.meta.url));
const LOAD_MS = 60_000;
const ACTION_MS = 30_000;
const PREFIX = 'E2E-';
const ERROR_ALERT = 'p[role="alert"]';
const LAYERS_SQL = 'SELECT layer, count() AS cis FROM cis GROUP BY layer ORDER BY layer';
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;

interface Api {
  gql: (query: string, variables?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  doql: (body: Record<string, unknown>) => Promise<{ status: number; body: unknown }>;
}

async function api(page: Page, tokenExchange: Promise<Response>): Promise<Api> {
  const tokens = (await (await tokenExchange).json()) as { access_token: string };
  const base = loadEnv().PUBLIC_API_URL;
  const headers = { authorization: 'Bearer ' + tokens.access_token, 'content-type': 'application/json' };
  return {
    gql: async (query, variables) => {
      const res = await page.request.post(base + '/graphql', { headers, data: { query, variables } });
      const body = (await res.json()) as { data?: Record<string, unknown>; errors?: Array<{ message: string }> };
      if (body.errors !== undefined) throw new Error(body.errors.map((e) => e.message).join('; '));
      return body.data ?? {};
    },
    doql: async (data) => {
      const res = await page.request.post(base + '/api/v1/doql', { headers, data });
      return { status: res.status(), body: (await res.json()) as unknown };
    },
  };
}

test('DOQL runs read-only SQL as the tenant, saves it and serves it over REST', async ({ page }, testInfo) => {
  const locale = testInfo.project.name;
  if (!isLocale(locale)) throw new Error('project name must be a locale: ' + locale);
  test.setTimeout(LOAD_MS * 4);
  page.setDefaultTimeout(ACTION_MS);
  const t = (key: string, params?: Record<string, string>): string => translate(locale, key as Parameters<typeof translate>[1], params);
  const name = PREFIX + locale + ' layers';

  const tokenExchange = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/protocol/openid-connect/token'));
  await page.goto('/' + locale + '/doql');
  await signIn(page, locale);
  const client = await api(page, tokenExchange);
  const existing = (await client.gql('{ doqlQueries { id name } }'))['doqlQueries'] as Array<{ id: string; name: string }>;
  for (const q of existing.filter((x) => x.name === name)) await client.gql('mutation($id: UUID!) { deleteDoqlQuery(id: $id) }', { id: q.id });

  const views = page.getByRole('list', { name: t('doql.schema.title') });
  for (const view of DOQL_VIEW_NAMES) await expect(views.getByRole('button', { name: view, exact: true })).toBeVisible({ timeout: LOAD_MS });

  const editor = page.getByRole('textbox', { name: t('doql.editor.label') });
  await editor.fill(LAYERS_SQL);
  await page.getByRole('button', { name: t('doql.editor.run'), exact: true }).click();
  const grid = page.getByRole('table', { name: t('doql.result.title') });
  await expect(grid.getByRole('columnheader')).toHaveText(['layer', 'cis'], { timeout: LOAD_MS });
  await expect(grid.getByRole('cell', { name: 'hardware', exact: true })).toBeVisible();
  const uiRows = (await grid.getByRole('row').count()) - 1;
  expect(uiRows).toBeGreaterThan(0);

  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: t('doql.result.download') }).click()]);
  expect(readFileSync(await download.path(), 'utf8').split('\r\n')[0]).toBe('layer,cis');

  await editor.fill('SELECT count() FROM ' + loadEnv().CLICKHOUSE_DB + '.ci_history');
  await editor.press('Control+Enter');
  await expect(page.locator(ERROR_ALERT)).toContainText('privileges', { timeout: LOAD_MS });

  await editor.fill(LAYERS_SQL);
  await editor.press('Control+Enter');
  await expect(page.locator(ERROR_ALERT)).toHaveCount(0, { timeout: LOAD_MS });
  await expect(grid.getByRole('cell', { name: 'hardware', exact: true })).toBeVisible();
  const form = page.getByRole('form', { name: t('doql.saved.form') });
  await form.getByRole('textbox', { name: t('doql.saved.name') }).fill(name);
  await form.getByRole('button', { name: t('doql.saved.save') }).click();
  const saved = page.getByRole('list', { name: t('doql.saved.title') });
  await expect(saved.getByRole('button', { name, exact: true })).toBeVisible();

  const byName = await client.doql({ savedQuery: name });
  expect(byName.status).toBe(HTTP_OK);
  const result = byName.body as DoqlResult;
  expect(result.columns.map((c) => c.name)).toEqual(['layer', 'cis']);
  expect(result.rowCount).toBe(uiRows);
  expect((await client.doql({ savedQuery: name, sql: 'SELECT 1' })).status).toBe(HTTP_BAD_REQUEST);

  await expect(page.locator(ERROR_ALERT)).toHaveCount(0);
  await page.screenshot({ path: screenshotsDir + 'doql-' + locale + '.png', fullPage: true });
  await saved.getByRole('button', { name: t('doql.saved.deleteOf', { name }) }).click();
  await expect(saved.getByRole('button', { name, exact: true })).toHaveCount(0);
});
