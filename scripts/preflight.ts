#!/usr/bin/env -S node --import tsx
// Standalone preflight runner. Verifies the test/deploy environment BEFORE
// vitest spins up. Mirrors `tests/integration/_preflight/preflight.test.ts`
// but is callable from CI/CD and `make pre-deploy` without depending on the
// test framework.
//
// Exit codes:
//   0 — safe to proceed
//   2 — env broken (treat as build/CI infra failure, not code failure)
//   3 — degraded (a soft dependency is unavailable; allowed via --allow-degraded)
//
// Usage:
//   npx tsx scripts/preflight.ts                # strict; any miss → exit 2
//   npx tsx scripts/preflight.ts --json         # machine-readable
//   npx tsx scripts/preflight.ts --verbose

import { Client as PgClient } from 'pg';

type CheckOutcome = 'pass' | 'fail' | 'degraded';
type Check = {
  id: string;
  description: string;
  category: 'runtime' | 'env' | 'database' | 'optional';
  fn: () => Promise<{ outcome: CheckOutcome; detail?: string }>;
};

const checks: Check[] = [
  {
    id: 'node.version',
    description: 'Node major version >= 20',
    category: 'runtime',
    fn: async () => {
      const major = Number(process.versions.node.split('.')[0]);
      if (major < 20) return { outcome: 'fail', detail: `node ${process.versions.node}` };
      return { outcome: 'pass' };
    },
  },
  {
    id: 'node.abort-controller',
    description: 'AbortController + AbortSignal.timeout present',
    category: 'runtime',
    fn: async () => {
      if (typeof AbortController !== 'function')
        return { outcome: 'fail', detail: 'AbortController missing' };
      if (typeof AbortSignal?.timeout !== 'function')
        return { outcome: 'fail', detail: 'AbortSignal.timeout missing' };
      return { outcome: 'pass' };
    },
  },
  {
    id: 'node.fetch',
    description: 'global fetch present',
    category: 'runtime',
    fn: async () => {
      if (typeof globalThis.fetch !== 'function')
        return { outcome: 'fail', detail: 'fetch missing' };
      return { outcome: 'pass' };
    },
  },
  {
    id: 'env.database-url',
    description: 'DATABASE_URL set and looks like a postgres URL',
    category: 'env',
    fn: async () => {
      const v = process.env.DATABASE_URL;
      if (!v) return { outcome: 'fail', detail: 'DATABASE_URL missing' };
      if (!v.startsWith('postgres://') && !v.startsWith('postgresql://')) {
        return { outcome: 'fail', detail: 'not a postgres URL' };
      }
      return { outcome: 'pass' };
    },
  },
  {
    id: 'env.auth-database-url',
    description: 'AUTH_DATABASE_URL set and looks like a postgres URL',
    category: 'env',
    fn: async () => {
      const v = process.env.AUTH_DATABASE_URL;
      if (!v) return { outcome: 'fail', detail: 'AUTH_DATABASE_URL missing' };
      if (!v.startsWith('postgres://') && !v.startsWith('postgresql://')) {
        return { outcome: 'fail', detail: 'not a postgres URL' };
      }
      return { outcome: 'pass' };
    },
  },
  {
    id: 'db.reachable',
    description: 'DATABASE_URL connects and answers SELECT 1',
    category: 'database',
    fn: async () => {
      const url = process.env.DATABASE_URL;
      if (!url) return { outcome: 'fail', detail: 'DATABASE_URL missing (caught earlier)' };
      const client = new PgClient({ connectionString: url, statement_timeout: 2000 });
      try {
        await client.connect();
        const r = await client.query<{ one: number }>('SELECT 1::int AS one');
        if (r.rows[0]?.one !== 1) return { outcome: 'fail', detail: 'unexpected row' };
        return { outcome: 'pass' };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return { outcome: 'fail', detail: `connect failed: ${msg}` };
      } finally {
        try {
          await client.end();
        } catch {
          // ignore
        }
      }
    },
  },
  {
    id: 'db.schema',
    description: 'Test DB has core tables (migrations applied)',
    category: 'database',
    fn: async () => {
      const url = process.env.DATABASE_URL;
      if (!url) return { outcome: 'fail', detail: 'DATABASE_URL missing' };
      const client = new PgClient({ connectionString: url, statement_timeout: 2000 });
      try {
        await client.connect();
        const required = ['tenants', 'operators', 'events', 'actions', 'conversations'];
        const r = await client.query<{ table_name: string }>(
          `SELECT table_name FROM information_schema.tables
            WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
          [required],
        );
        const found = new Set(r.rows.map((row) => row.table_name));
        const missing = required.filter((t) => !found.has(t));
        if (missing.length > 0) {
          return { outcome: 'fail', detail: `missing tables: ${missing.join(', ')}` };
        }
        return { outcome: 'pass' };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return { outcome: 'fail', detail: `query failed: ${msg}` };
      } finally {
        try {
          await client.end();
        } catch {
          // ignore
        }
      }
    },
  },
];

type Result = {
  id: string;
  description: string;
  category: Check['category'];
  outcome: CheckOutcome;
  detail?: string;
  durationMs: number;
};

async function main() {
  const args = new Set(process.argv.slice(2));
  const json = args.has('--json');
  const verbose = args.has('--verbose');
  const allowDegraded = args.has('--allow-degraded');

  const results: Result[] = [];
  for (const c of checks) {
    const t0 = performance.now();
    let outcome: CheckOutcome;
    let detail: string | undefined;
    try {
      const r = await c.fn();
      outcome = r.outcome;
      detail = r.detail;
    } catch (e) {
      outcome = 'fail';
      detail = e instanceof Error ? e.message : String(e);
    }
    const durationMs = performance.now() - t0;
    results.push({
      id: c.id,
      description: c.description,
      category: c.category,
      outcome,
      detail,
      durationMs,
    });
  }

  const failed = results.filter((r) => r.outcome === 'fail');
  const degraded = results.filter((r) => r.outcome === 'degraded');
  const readiness =
    failed.length > 0 ? 'blocked' : degraded.length > 0 ? 'degraded-only' : 'safe-to-deploy';

  if (json) {
    process.stdout.write(`${JSON.stringify({ readiness, results }, null, 2)}\n`);
  } else {
    for (const r of results) {
      const icon = r.outcome === 'pass' ? 'OK' : r.outcome === 'degraded' ? 'DEG' : 'FAIL';
      const line = `[${icon.padEnd(4)}] ${r.id} (${r.durationMs.toFixed(0)}ms) — ${r.description}`;
      process.stdout.write(`${line}\n`);
      if (r.detail && (r.outcome !== 'pass' || verbose)) {
        process.stdout.write(`        ${r.detail}\n`);
      }
    }
    process.stdout.write(`\nreadiness: ${readiness}\n`);
  }

  if (readiness === 'blocked') process.exit(2);
  if (readiness === 'degraded-only' && !allowDegraded) process.exit(3);
  process.exit(0);
}

main().catch((e) => {
  process.stderr.write(`preflight: unhandled error: ${e instanceof Error ? e.stack : String(e)}\n`);
  process.exit(2);
});
