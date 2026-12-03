// T-671 REQ-UI-022 (ADR-079, ADR-087) — DOQL through its API on the real stack, per locale project. The console has no
// DOQL screen (ADR-087); DOQL is served by GraphQL and REST `POST /api/v1/doql` to integrations and scripts:
// - the console's navigation offers no DOQL entry and `/<locale>/doql` is not a page;
// - GraphQL lists every view of the contract;
// - a query counting the tenant's CIs by layer is saved by name; REST runs it by that name, and as SQL, with the same
//   columns and rows, run as the tenant's read-only ClickHouse user;
// - a query naming the analytics table itself is refused with ClickHouse's message, as is a body giving both SQL and a
//   name; the saved query is deleted again.
import { expect, test, type Page, type Response } from '@playwright/test';
import { loadEnv } from '@openmap/config';
import { DOQL_VIEW_NAMES, type DoqlResult } from '@openmap/contracts';
import { isLocale, translate } from '@openmap/i18n';
import { signIn } from './auth';

const LOAD_MS = 60_000;
const PREFIX = 'E2E-';
const LAYERS_SQL = 'SELECT layer, count() AS cis FROM cis GROUP BY layer ORDER BY layer';
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;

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

test('DOQL serves read-only SQL over GraphQL and REST, with no console screen', async ({ page }, testInfo) => {
  const locale = testInfo.project.name;
  if (!isLocale(locale)) throw new Error('project name must be a locale: ' + locale);
  test.setTimeout(LOAD_MS * 3);
  const name = PREFIX + locale + ' layers';

  const tokenExchange = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/protocol/openid-connect/token'));
  await page.goto('/' + locale);
  await signIn(page, locale);
  const client = await api(page, tokenExchange);

  const nav = page.getByRole('navigation', { name: translate(locale, 'nav.primary') });
  await expect(nav.locator('a[href$="/doql"]')).toHaveCount(0);
  expect((await page.request.get('/' + locale + '/doql')).status()).toBe(HTTP_NOT_FOUND);

  const schema = (await client.gql('{ doqlSchema { name } }'))['doqlSchema'] as Array<{ name: string }>;
  expect(schema.map((v) => v.name).sort()).toEqual([...DOQL_VIEW_NAMES].sort());

  const existing = (await client.gql('{ doqlQueries { id name } }'))['doqlQueries'] as Array<{ id: string; name: string }>;
  for (const q of existing.filter((x) => x.name === name)) await client.gql('mutation($id: UUID!) { deleteDoqlQuery(id: $id) }', { id: q.id });
  const saved = (await client.gql('mutation($input: DoqlQueryInput!) { saveDoqlQuery(input: $input) { id name } }', {
    input: { name, sql: LAYERS_SQL },
  }))['saveDoqlQuery'] as { id: string; name: string };
  expect(saved.name).toBe(name);

  const bySql = await client.doql({ sql: LAYERS_SQL });
  expect(bySql.status).toBe(HTTP_OK);
  const sqlResult = bySql.body as DoqlResult;
  expect(sqlResult.columns.map((c) => c.name)).toEqual(['layer', 'cis']);
  expect(sqlResult.rows.map((row) => (row as unknown[])[0])).toContain('hardware');

  const byName = await client.doql({ savedQuery: name });
  expect(byName.status).toBe(HTTP_OK);
  const nameResult = byName.body as DoqlResult;
  expect(nameResult.columns.map((c) => c.name)).toEqual(['layer', 'cis']);
  expect(nameResult.rowCount).toBe(sqlResult.rowCount);

  const outside = await client.doql({ sql: 'SELECT count() FROM ' + loadEnv().CLICKHOUSE_DB + '.ci_history' });
  expect(outside.status).toBe(HTTP_BAD_REQUEST);
  expect(JSON.stringify(outside.body)).toContain('privileges');
  expect((await client.doql({ savedQuery: name, sql: 'SELECT 1' })).status).toBe(HTTP_BAD_REQUEST);

  expect((await client.gql('mutation($id: UUID!) { deleteDoqlQuery(id: $id) }', { id: saved.id }))['deleteDoqlQuery']).toBe(true);
  expect(((await client.gql('{ doqlQueries { name } }'))['doqlQueries'] as Array<{ name: string }>).map((q) => q.name)).not.toContain(name);
});
