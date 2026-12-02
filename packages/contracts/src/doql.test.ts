// T-668 REQ-UI-022 (ADR-079) — the DOQL contract: the tenant identifier is a ClickHouse identifier from the tenant id
// alone, a statement loses its trailing semicolons, the REST request takes SQL or a saved query (not both), saved
// queries are trimmed and bounded, and a result writes as CSV with arrays and maps as JSON.
import { DOQL } from '@openmap/constants';
import { describe, expect, it } from 'vitest';
import { DOQL_VIEW_NAMES, DOQL_VIEWS, doqlCsv, doqlIdentifier, doqlQueryInputSchema, doqlRequestSchema, doqlStatement } from './doql.js';

describe('DOQL contract', () => {
  it('names the tenant database from the tenant id only', () => {
    expect(doqlIdentifier('4CA6233C-BA82-489E-9D80-0A048BDF2613')).toBe('doql_4ca6233cba82489e9d800a048bdf2613');
    expect(() => doqlIdentifier("x'; DROP DATABASE openmap")).toThrow();
  });

  it('runs one statement without its trailing semicolons', () => {
    expect(doqlStatement('  SELECT 1;;  \n')).toBe('SELECT 1');
    expect(doqlStatement("SELECT ';' AS s")).toBe("SELECT ';' AS s");
  });

  it('describes every view with named, typed columns', () => {
    expect(Object.keys(DOQL_VIEWS).sort()).toEqual([...DOQL_VIEW_NAMES].sort());
    for (const name of DOQL_VIEW_NAMES) {
      const columns = DOQL_VIEWS[name];
      expect(columns.length).toBeGreaterThan(0);
      expect(new Set(columns.map((col) => col.name)).size).toBe(columns.length);
    }
  });

  it('takes either SQL or a saved query name', () => {
    expect(doqlRequestSchema.safeParse({ sql: 'SELECT 1' }).success).toBe(true);
    expect(doqlRequestSchema.safeParse({ savedQuery: 'servers' }).success).toBe(true);
    expect(doqlRequestSchema.safeParse({ sql: 'SELECT 1', savedQuery: 'servers' }).success).toBe(false);
    expect(doqlRequestSchema.safeParse({}).success).toBe(false);
    expect(doqlRequestSchema.safeParse({ sql: 'x'.repeat(DOQL.maxSqlLength + 1) }).success).toBe(false);
  });

  it('trims and bounds a saved query', () => {
    expect(doqlQueryInputSchema.parse({ name: '  Servers  ', sql: ' SELECT 1 ' })).toEqual({ name: 'Servers', description: '', sql: 'SELECT 1' });
    expect(doqlQueryInputSchema.safeParse({ name: ' ', sql: 'SELECT 1' }).success).toBe(false);
    expect(doqlQueryInputSchema.safeParse({ name: 'n'.repeat(DOQL.maxNameLength + 1), sql: 'SELECT 1' }).success).toBe(false);
  });

  it('writes a result as CSV', () => {
    const csv = doqlCsv({
      columns: [{ name: 'name', type: 'String' }, { name: 'tags', type: 'Array(String)' }, { name: 'n', type: 'UInt64' }, { name: 'gone', type: 'Nullable(String)' }],
      rows: [['srv, 1', ['a', 'b'], '42', null]],
    });
    expect(csv).toBe('name,tags,n,gone\r\n"srv, 1","[""a"",""b""]",42,\r\n');
  });
});
