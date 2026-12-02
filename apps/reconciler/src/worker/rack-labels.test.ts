// T-676 REQ-DCIM-010 — rack labelling of power samples: only `dcim.power.watts` samples with a rack name and no rack id
// are looked up, once per tenant and name; a resolved name gets `rack_id`, an unresolved one is left as it is, and a
// sample that already has a rack id or another metric is untouched.
import { describe, expect, it, vi } from 'vitest';
import { labelRacks, type RackLookup } from './rack-labels.js';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const RACK_A1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('labelRacks', () => {
  it('adds the rack id where the name resolves, asking once per tenant and name', async () => {
    const lookup = vi.fn<RackLookup>((tenantId, names) => Promise.resolve(new Map(tenantId === A && names.includes('A-01') ? [['A-01', RACK_A1]] : [])));
    const rows = [
      { tenant_id: A, metric: 'dcim.power.watts', labels: { rack: 'A-01', pdu: 'P1' } },
      { tenant_id: A, metric: 'dcim.power.watts', labels: { rack: 'A-01', pdu: 'P2' } },
      { tenant_id: A, metric: 'dcim.power.watts', labels: { rack: 'A-99' } },
      { tenant_id: B, metric: 'dcim.power.watts', labels: { rack: 'A-01' } },
      { tenant_id: A, metric: 'dcim.power.watts', labels: { rack: 'A-01', rack_id: 'kept' } },
      { tenant_id: A, metric: 'dcim.outlet.watts', labels: { rack: 'A-01' } },
      { tenant_id: A, metric: 'dcim.power.watts', labels: {} },
    ];
    const out = await labelRacks(rows, lookup);
    expect(out.map((r) => r.labels['rack_id'] ?? null)).toEqual([RACK_A1, RACK_A1, null, null, 'kept', null, null]);
    expect(out[0]?.labels).toEqual({ rack: 'A-01', pdu: 'P1', rack_id: RACK_A1 });
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(lookup).toHaveBeenCalledWith(A, ['A-01', 'A-99']);
    expect(lookup).toHaveBeenCalledWith(B, ['A-01']);
  });

  it('does not look anything up when no sample needs a rack', async () => {
    const lookup = vi.fn<RackLookup>(() => Promise.resolve(new Map()));
    const rows = [{ tenant_id: A, metric: 'host.cpu.utilisation_percent', labels: {} }];
    expect(await labelRacks(rows, lookup)).toEqual(rows);
    expect(lookup).not.toHaveBeenCalled();
  });
});
