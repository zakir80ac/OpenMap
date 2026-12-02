// REQ-UI-022 (ADR-079) — DOQL as the DOQL screen reads and writes it: the views, a query's result, saved queries.
import { queryOptions } from '@tanstack/react-query';
import type { DoqlColumn, DoqlResult } from '@openmap/contracts';
import { gql } from './graphql';

export interface DoqlViewInfo {
  name: string;
  columns: DoqlColumn[];
}

export interface DoqlSavedQuery {
  id: string;
  name: string;
  description: string;
  sql: string;
  createdBy: string;
  updatedBy: string;
  updatedAt: string;
}

export interface DoqlSavedQueryInput {
  name: string;
  description: string;
  sql: string;
}

const SAVED = 'id name description sql createdBy updatedBy updatedAt';

export const doqlKey = ['doql'] as const;

export function doqlSchemaQuery() {
  return queryOptions({
    queryKey: [...doqlKey, 'schema'] as const,
    queryFn: ({ signal }) => gql<{ doqlSchema: DoqlViewInfo[] }>('query DoqlSchema { doqlSchema { name columns { name type } } }', undefined, signal).then((d) => d.doqlSchema),
    staleTime: Infinity,
  });
}

export function doqlQueriesQuery() {
  return queryOptions({
    queryKey: [...doqlKey, 'queries'] as const,
    queryFn: ({ signal }) => gql<{ doqlQueries: DoqlSavedQuery[] }>('query DoqlQueries { doqlQueries { ' + SAVED + ' } }', undefined, signal).then((d) => d.doqlQueries),
  });
}

export function runDoql(sql: string): Promise<DoqlResult> {
  return gql<{ runDoql: DoqlResult }>('query RunDoql($sql: String!) { runDoql(sql: $sql) { columns { name type } rows rowCount truncated elapsedMs rowsRead } }', { sql }).then((d) => d.runDoql);
}

export function saveDoqlQuery(id: string | null, input: DoqlSavedQueryInput): Promise<DoqlSavedQuery> {
  return gql<{ saveDoqlQuery: DoqlSavedQuery }>('mutation SaveDoqlQuery($id: UUID, $input: DoqlQueryInput!) { saveDoqlQuery(id: $id, input: $input) { ' + SAVED + ' } }', { id, input }).then(
    (d) => d.saveDoqlQuery,
  );
}

export function deleteDoqlQuery(id: string): Promise<boolean> {
  return gql<{ deleteDoqlQuery: boolean }>('mutation DeleteDoqlQuery($id: UUID!) { deleteDoqlQuery(id: $id) }', { id }).then((d) => d.deleteDoqlQuery);
}
