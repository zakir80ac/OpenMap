// T-670 REQ-UI-022 (ADR-079) — DOQL in en and ar:
// - the views are listed; opening one shows its columns; choosing a name inserts it into the editor;
// - Run sends the editor's SQL; the result grid shows the columns and rows, the summary and the truncation flag;
// - a refused query shows ClickHouse's message;
// - a saved query loads into the editor, is updated in place, and can be deleted; a new one is saved without an id.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DOQL } from '@openmap/constants';
import { DOQL_VIEW_NAMES, DOQL_VIEWS } from '@openmap/contracts';
import { LOCALES, translate, type MessageKey } from '@openmap/i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AuthModule from '@/lib/auth';
import type { AuthValue } from '@/lib/auth';
import { Providers } from '@/providers';
import { DoqlView } from './DoqlView';

const authValue = (): AuthValue =>
  ({ status: 'signed-in', user: { subject: 's1', username: 'op', displayName: 'Operator', email: 'o@bank.local', tenant: 'default', roles: ['openmap-operator'] }, reason: undefined, reasonDetail: undefined, can: () => true, getAccessToken: () => 'tok', signIn: () => Promise.resolve(undefined), completeSignIn: () => Promise.resolve('/'), signOut: () => Promise.resolve(undefined) }) as unknown as AuthValue;
vi.mock('@/lib/auth', async (importOriginal) => ({ ...(await importOriginal<typeof AuthModule>()), useAuth: () => authValue(), useCan: () => authValue().can }));
// jsdom gives the scroll container no height, so the virtualiser would render no row; the test renders them all.
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, estimateSize }: { count: number; estimateSize: () => number }) => ({
    getTotalSize: () => count * estimateSize(),
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: index * estimateSize(), size: estimateSize() })),
  }),
}));

const SAVED_ID = '11111111-1111-4111-8111-111111111111';
const saved = { id: SAVED_ID, name: 'Hosts by layer', description: 'every host', sql: 'SELECT name FROM cis', createdBy: 'op', updatedBy: 'op', updatedAt: '2026-12-01T09:00:00.000Z' };

interface Call {
  query: string;
  variables: Record<string, unknown> | undefined;
}
const calls: Call[] = [];

function respond(body: Call): unknown {
  const q = body.query;
  if (q.includes('DoqlSchema')) return { data: { doqlSchema: DOQL_VIEW_NAMES.map((name) => ({ name, columns: DOQL_VIEWS[name] })) } };
  if (q.includes('DoqlQueries')) return { data: { doqlQueries: [saved] } };
  if (q.includes('RunDoql')) {
    const sql = String(body.variables?.['sql']);
    if (sql.includes('nope')) return { errors: [{ message: "DOQL: Code: 60. DB::Exception: Unknown table expression identifier 'nope'. (UNKNOWN_TABLE)" }] };
    return {
      data: {
        runDoql: {
          columns: [{ name: 'layer', type: 'LowCardinality(String)' }, { name: 'cis', type: 'UInt64' }, { name: 'tags', type: 'Array(String)' }],
          rows: [['hardware', '40', ['rack']], ['applications', '12', null]],
          rowCount: 2,
          truncated: true,
          elapsedMs: 7,
          rowsRead: 52,
        },
      },
    };
  }
  if (q.includes('SaveDoqlQuery')) return { data: { saveDoqlQuery: { ...saved, ...(body.variables?.['input'] as object), id: (body.variables?.['id'] as string | null) ?? '22222222-2222-4222-8222-222222222222' } } };
  if (q.includes('DeleteDoqlQuery')) return { data: { deleteDoqlQuery: true } };
  return { errors: [{ message: 'unexpected ' + q }] };
}

beforeEach(() => {
  calls.length = 0;
  process.env['NEXT_PUBLIC_API_URL'] = 'http://api.test';
  vi.stubGlobal(
    'fetch',
    vi.fn((_url: string, init?: RequestInit) => {
      const body = JSON.parse(init?.body as string) as Call;
      calls.push(body);
      return Promise.resolve(new Response(JSON.stringify(respond(body)), { status: 200, headers: { 'content-type': 'application/json' } }));
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe.each(LOCALES)('DoqlView (%s)', (locale) => {
  const t = (key: string, params?: Record<string, string>): string => translate(locale, key as MessageKey, params);

  it('browses the views, runs a query, shows its rows and manages saved queries', async () => {
    render(
      <Providers locale={locale}>
        <DoqlView />
      </Providers>,
    );
    const views = await screen.findByRole('list', { name: t('doql.schema.title') });
    expect(within(views).getByRole('button', { name: 'relationships' })).toBeTruthy();
    fireEvent.click(within(views).getByRole('button', { name: t('doql.schema.columnsOf', { view: 'cis' }) }));
    const columns = screen.getByRole('list', { name: t('doql.schema.columnsOf', { view: 'cis' }) });
    expect(within(columns).getByText('attributes')).toBeTruthy();

    const editor = screen.getByRole<HTMLTextAreaElement>('textbox', { name: t('doql.editor.label') });
    expect(editor.value).toBe(DOQL.starterQuery);
    fireEvent.change(editor, { target: { value: 'SELECT  FROM x' } });
    editor.setSelectionRange('SELECT '.length, 'SELECT '.length);
    fireEvent.click(within(columns).getByRole('button', { name: /^layer/u }));
    expect(editor.value).toBe('SELECT layer FROM x');

    fireEvent.change(editor, { target: { value: 'SELECT layer, count() AS cis, any(tags) AS tags FROM cis GROUP BY layer' } });
    fireEvent.click(screen.getByRole('button', { name: t('doql.editor.run') }));
    const grid = await screen.findByRole('table', { name: t('doql.result.title') });
    expect(within(grid).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['layer', 'cis', 'tags']);
    expect(within(grid).getAllByRole('row')).toHaveLength(3);
    expect(within(grid).getByText('["rack"]')).toBeTruthy();
    expect(within(grid).getByText(t('doql.null'))).toBeTruthy();
    expect(calls.find((c) => c.query.includes('RunDoql'))?.variables).toEqual({ sql: 'SELECT layer, count() AS cis, any(tags) AS tags FROM cis GROUP BY layer' });
    expect(screen.getByText(t('doql.result.truncated', { rows: new Intl.NumberFormat(locale === 'ar' ? 'ar' : 'en').format(DOQL.maxRows) }), { exact: false })).toBeTruthy();

    fireEvent.change(editor, { target: { value: 'SELECT * FROM nope' } });
    fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true });
    expect((await screen.findByRole('alert')).textContent).toMatch(/UNKNOWN_TABLE/u);

    const savedList = await screen.findByRole('list', { name: t('doql.saved.title') });
    fireEvent.click(within(savedList).getByRole('button', { name: 'Hosts by layer' }));
    expect(editor.value).toBe('SELECT name FROM cis');
    const form = screen.getByRole('form', { name: t('doql.saved.form') });
    fireEvent.change(within(form).getByRole('textbox', { name: t('doql.saved.name') }), { target: { value: 'Hosts' } });
    fireEvent.click(within(form).getByRole('button', { name: t('doql.saved.update') }));
    await waitFor(() => {
      expect(calls.find((c) => c.query.includes('SaveDoqlQuery'))?.variables).toEqual({ id: SAVED_ID, input: { name: 'Hosts', description: 'every host', sql: 'SELECT name FROM cis' } });
    });
    fireEvent.click(within(form).getByRole('button', { name: t('doql.saved.new') }));
    fireEvent.change(within(form).getByRole('textbox', { name: t('doql.saved.name') }), { target: { value: 'Copy' } });
    fireEvent.click(within(form).getByRole('button', { name: t('doql.saved.save') }));
    await waitFor(() => {
      expect(calls.filter((c) => c.query.includes('SaveDoqlQuery'))[1]?.variables).toMatchObject({ id: null, input: { name: 'Copy' } });
    });
    fireEvent.click(within(savedList).getByRole('button', { name: t('doql.saved.deleteOf', { name: 'Hosts by layer' }) }));
    await waitFor(() => {
      expect(calls.find((c) => c.query.includes('DeleteDoqlQuery'))?.variables).toEqual({ id: SAVED_ID });
    });
  });
});
