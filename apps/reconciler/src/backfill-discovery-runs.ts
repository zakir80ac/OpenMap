// REQ-UI-017 REQ-UI-023 (ADR-085) — copies the collector runs recorded in Postgres into ClickHouse `discovery_runs`, for
// the runs finished before the dispatcher copied them as their jobs completed. Safe to run again: the table keeps one
// row per run.
// Usage: node dist/backfill-discovery-runs.js [--tenant <id>]
import { loadEnv } from '@openmap/config';
import { ANALYTICS } from '@openmap/constants';
import { createPrismaClient } from '@openmap/db';
import { backfillDiscoveryRuns } from './worker/discovery-runs.js';
import { createClickHouse } from './worker/dispatcher.js';

function parseArgs(argv: readonly string[]): { tenant: string | null } {
  let tenant: string | null = null;
  for (let i = 0; i < argv.length; i++) if (argv[i] === '--tenant') tenant = argv[++i] ?? null;
  return { tenant };
}

async function main(): Promise<void> {
  const [, , ...argv] = process.argv;
  const args = parseArgs(argv);
  const env = loadEnv();
  const prisma = createPrismaClient(env);
  const clickhouse = createClickHouse(env);
  const started = Date.now();
  const report = await backfillDiscoveryRuns(prisma, clickhouse, env.CLICKHOUSE_DB, ANALYTICS.discoveryRunBackfillPage, args.tenant);
  console.log(JSON.stringify({ msg: 'discovery runs copied', tenant: args.tenant, ...report, ms: Date.now() - started }));
  await clickhouse.close();
  await prisma.$disconnect();
}

if (process.argv[1]?.endsWith('backfill-discovery-runs.js') === true || process.argv[1]?.endsWith('backfill-discovery-runs.ts') === true) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
