// REQ-PERF-006 — the fleet snapshot's orders computed in a worker thread, so a 500k-row tenant's rebuild (seconds of
// sorting) never holds the API's event loop. One message in (FleetColumns), one out (FleetOrders, buffers transferred).
import { parentPort } from 'node:worker_threads';
import { orderFleet, transferables, type FleetColumns } from './fleet-order.js';

parentPort?.once('message', (columns: FleetColumns) => {
  const orders = orderFleet(columns);
  parentPort?.postMessage(orders, transferables(orders));
});
