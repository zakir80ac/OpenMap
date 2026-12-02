// T-682 REQ-PERF-006 — a fleet page answers `ci { ... }` from its snapshot only when every selected field is one the
// snapshot holds (id, name, displayName, code, type, layer); another field, a nested selection or a fragment makes it
// load the CI as before.
import { Kind, parse, type FieldNode, type GraphQLResolveInfo, type OperationDefinitionNode } from 'graphql';
import { describe, expect, it } from 'vitest';
import { selectsOnly } from './telemetry.resolver.js';

const ALLOWED = new Set(['id', 'name', 'displayName', 'code', 'type', 'layer', '__typename']);

/** The resolve info of the `ci` field in a query such as `{ ci { id name } }`. */
function infoOf(query: string): GraphQLResolveInfo {
  const operation = parse(query).definitions[0] as OperationDefinitionNode;
  const field = operation.selectionSet.selections.find((s): s is FieldNode => s.kind === Kind.FIELD);
  if (field === undefined) throw new Error('no field in ' + query);
  return { fieldNodes: [field] } as unknown as GraphQLResolveInfo;
}

describe('fleet row CI selection', () => {
  it('answers the console and k6 selections from the snapshot', () => {
    expect(selectsOnly(infoOf('{ ci { id name displayName code type layer } }'), ALLOWED)).toBe(true);
    expect(selectsOnly(infoOf('{ ci { id displayName type layer __typename } }'), ALLOWED)).toBe(true);
  });

  it('loads the CI for any other field, a nested selection or a fragment', () => {
    expect(selectsOnly(infoOf('{ ci { id lifecycle } }'), ALLOWED)).toBe(false);
    expect(selectsOnly(infoOf('{ ci { id health { state } } }'), ALLOWED)).toBe(false);
    expect(selectsOnly(infoOf('{ ci { id ... on Ci { tags } } }'), ALLOWED)).toBe(false);
  });
});
