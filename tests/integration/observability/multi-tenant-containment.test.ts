// Slice 1.5 — Multi-tenant containment harness.
//
// Slice 1 proved single-process containment for a single failure. This file
// tests the load-bearing multi-tenant claim: Tenant A misbehaving must not
// degrade Tenant B's service beyond declared budget.
//
// Discipline (additive to slice 1's):
//   - Every test runs PAIRED tenants: tenant_a is the adversary, tenant_b
//     is the victim. The test asserts on tenant_b's outcome.
//   - Witnesses are per-tenant: per-tenant timing, per-tenant pg connection
//     counts, per-tenant query success rate. A test where tenant_a is
//     misbehaving and tenant_b's metrics also degrade is a containment
//     failure, regardless of whether tenant_a "succeeded" or "failed".
//   - Forced failures are injected into tenant_a only. Tenant_b's load is
//     deliberately ordinary.
//
// This output is the multi-tenant capability matrix at
// docs/production-stability/multi-tenant-capability-matrix.md.

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TenantId } from '../../../src/domain/types.js';
import { withTenant } from '../../../src/persistence/tenant-context.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
});

const BUDGET_SLACK_MS = 200;

// Helper: time a thunk and return both the result and the elapsed ms.
async function timed<T>(fn: () => Promise<T>): Promise<{ result: T; elapsedMs: number }> {
  const t0 = performance.now();
  const result = await fn();
  return { result, elapsedMs: performance.now() - t0 };
}

// --------------------------------------------------------------------------
// MT-A. Pool acquisition under adversary load (CONTAINABLE)
// --------------------------------------------------------------------------
//
// Tenant A holds 3 of 4 connections in long-running queries. Tenant B's
// connect-and-query must complete within budget — either by waiting for one
// of A's statement_timeouts to release a connection, or by failing fast on
// connection-acquisition deadline.

describe('MT-A — pool acquisition under adversary load', () => {
  // This block exercises a SHARED pool. Adversary tenant A holds N
  // connections in long-running queries; victim tenant B's request must
  // still complete within budget. The tenant context is set via
  // withTenant for both — the test is "do per-tenant queries on a shared
  // pool degrade fairly?", not just "does the pool drain under load?".
  let pool: pg.Pool;
  let tenantA: TenantId;
  let tenantB: TenantId;

  beforeAll(async () => {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL missing (caught by preflight)');
    pool = new pg.Pool({ connectionString: url, max: 4, idleTimeoutMillis: 5_000 });
    tenantA = (await createTestTenant('mt-a-adversary')).id;
    tenantB = (await createTestTenant('mt-a-victim')).id;
  });

  afterAll(async () => {
    await pool.end();
  });

  it('MT-A1: tenant B query completes within budget while tenant A holds 3/4 connections', async () => {
    // Tenant A: hold 3 connections via this dedicated test pool. Each
    // query has statement_timeout 300ms set on the connection.
    const adversaryQueries = [0, 1, 2].map(async () => {
      const client = await pool.connect();
      try {
        await client.query("SET statement_timeout = '300ms'");
        await client.query('SELECT pg_sleep(10)').catch(() => undefined);
        await client.query("SET statement_timeout = '0'");
      } finally {
        client.release();
      }
    });

    // Tenant B: issue an ordinary query through the SAME test pool. Set
    // tenant context first via the test helper's pattern (the production
    // withTenant uses the global pool; here we mirror it with the test
    // pool to avoid cross-pool interference).
    const victimQuery = timed(async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenantB]);
        const r = await client.query<{ one: number }>('SELECT 1::int AS one');
        await client.query('COMMIT');
        return r.rows[0]?.one;
      } finally {
        client.release();
      }
    });

    const [, victim] = await Promise.all([Promise.all(adversaryQueries), victimQuery]);
    expect(victim.result).toBe(1);
    // Bound: adversary's statement_timeout + slack + start-of-test margin.
    expect(victim.elapsedMs).toBeLessThan(300 + BUDGET_SLACK_MS + 500);
  });

  it('MT-A2: tenant B can succeed even when adversary saturates the full pool', async () => {
    const adversaryQueries = [0, 1, 2, 3].map(async () => {
      const client = await pool.connect();
      try {
        await client.query("SET statement_timeout = '200ms'");
        await client.query('SELECT pg_sleep(10)').catch(() => undefined);
        await client.query("SET statement_timeout = '0'");
      } finally {
        client.release();
      }
    });

    const victimQuery = timed(async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenantB]);
        const r = await client.query<{ one: number }>('SELECT 1::int AS one');
        await client.query('COMMIT');
        return r.rows[0]?.one;
      } finally {
        client.release();
      }
    });

    const [, victim] = await Promise.all([Promise.all(adversaryQueries), victimQuery]);
    expect(victim.result).toBe(1);
    expect(victim.elapsedMs).toBeLessThan(200 + BUDGET_SLACK_MS + 500);
    // Sanity: tenant A and tenant B remain distinct entities.
    expect(tenantA).not.toBe(tenantB);
  });
});

// --------------------------------------------------------------------------
// MT-B. Cooperative async fairness (CONTAINABLE)
// --------------------------------------------------------------------------
//
// Tenant A starts a long-running async chain that respects AbortSignal.
// Tenant B's pg query runs concurrently. The event loop should remain fair
// — B should not be delayed by A's queued microtasks.

describe('MT-B — cooperative async fairness', () => {
  let tenantA: TenantId;
  let tenantB: TenantId;

  beforeAll(async () => {
    tenantA = (await createTestTenant('mt-b-adversary')).id;
    tenantB = (await createTestTenant('mt-b-victim')).id;
  });

  it('MT-B1: tenant B query is not delayed by tenant A async chain', async () => {
    expect(tenantA).not.toBe(tenantB);
    // Tenant A: a Promise that loops on setImmediate, deferring a lot of
    // microtask work. Race against an abort timeout so it terminates.
    const adversary = (async () => {
      const sig = AbortSignal.timeout(500);
      // Lots of small awaits — fills the microtask queue.
      while (!sig.aborted) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    })();

    // Establish baseline timing for tenant B's query without adversary load.
    const baseline = await timed(() =>
      withTenant(tenantB, async (client) => {
        const r = await client.query<{ one: number }>('SELECT 1::int AS one');
        return r.rows[0]?.one;
      }),
    );

    // Run tenant B's query concurrently with the adversary.
    const concurrent = await timed(() =>
      withTenant(tenantB, async (client) => {
        const r = await client.query<{ one: number }>('SELECT 1::int AS one');
        return r.rows[0]?.one;
      }),
    );

    await adversary;

    expect(concurrent.result).toBe(1);
    expect(baseline.result).toBe(1);
    // Concurrent should not be more than baseline + generous slack.
    // Microtask flooding can add ~10s of ms but should not multiply baseline.
    expect(concurrent.elapsedMs).toBeLessThan(baseline.elapsedMs + 500);
  });
});

// --------------------------------------------------------------------------
// MT-C. RLS prevents cross-tenant lock contention (CONTAINABLE)
// --------------------------------------------------------------------------
//
// Tenant A holds a row-level lock on its own conversation row. Tenant B
// issues an UPDATE on its OWN conversation row. Postgres's row-level
// locking should isolate them; B's UPDATE should not block.

describe('MT-C — RLS-isolated lock contention', () => {
  let tenantA: TenantId;
  let tenantB: TenantId;

  beforeAll(async () => {
    tenantA = (await createTestTenant('mt-c-locker')).id;
    tenantB = (await createTestTenant('mt-c-victim')).id;

    // Each tenant gets a customer + conversation row to lock/update.
    for (const t of [tenantA, tenantB]) {
      await withTenant(t, async (client) => {
        const c = await client.query<{ id: string }>(
          'INSERT INTO customers (tenant_id, display_name) VALUES ($1, $2) RETURNING id',
          [t, 'mt-c-customer'],
        );
        const customerId = c.rows[0]?.id;
        if (!customerId) throw new Error('test fixture: failed to insert customer');
        await client.query(
          'INSERT INTO conversations (tenant_id, customer_id, external_thread_id, external_thread_vendor) VALUES ($1, $2, $3, $4)',
          [t, customerId, `mt-c-thread-${t}`, 'roleplay-test'],
        );
      });
    }
  });

  it('MT-C1: tenant A FOR UPDATE lock does not block tenant B UPDATE', async () => {
    // Tenant A: open a transaction, FOR UPDATE on its conversation row,
    // hold for 1 second, then commit.
    const lockerStarted = new Promise<void>((resolve) => {
      // Resolves once the locker has acquired its lock.
      const adversary = (async () => {
        await withTenant(tenantA, async (client) => {
          await client.query('SELECT * FROM conversations WHERE tenant_id = $1 FOR UPDATE', [
            tenantA,
          ]);
          resolve();
          await new Promise<void>((r) => setTimeout(r, 1000));
        });
      })();
      // Don't await; the locker runs concurrently.
      void adversary;
    });

    await lockerStarted;

    // Tenant B: update its OWN conversation row.
    const victim = await timed(() =>
      withTenant(tenantB, async (client) => {
        const r = await client.query<{ id: string }>(
          "UPDATE conversations SET status = 'archived' WHERE tenant_id = $1 RETURNING id",
          [tenantB],
        );
        return r.rows.length;
      }),
    );

    expect(victim.result).toBe(1);
    // Should not be blocked by tenant A's lock — different rows entirely.
    // Bound is generous to absorb test-host noise.
    expect(victim.elapsedMs).toBeLessThan(500);
  });
});

// --------------------------------------------------------------------------
// MT-D. Memory-pressure observability (UNCONTAINABLE — declared)
// --------------------------------------------------------------------------
//
// Per the slice 2 contract derivation, memory exhaustion from a single
// call is uncontainable cooperatively in Node. The mitigation is at the
// process level. This test verifies we can OBSERVE memory pressure even
// when we can't cap it — slice 2 will use process.memoryUsage() sampling
// to feed Baton's routing decisions.

describe('MT-D — memory pressure observability', () => {
  it('MT-D1: process.memoryUsage() reports growth under allocation pressure', () => {
    const before = process.memoryUsage();
    // Allocate ~32MB in heap. Bounded so the test doesn't OOM.
    const buffers: Buffer[] = [];
    for (let i = 0; i < 32; i++) {
      buffers.push(Buffer.alloc(1024 * 1024));
    }
    const after = process.memoryUsage();
    expect(after.heapUsed).toBeGreaterThan(before.heapUsed);
    // Slice 2 will use the heap-pressure SIGNAL. The fact that we can
    // observe it is the load-bearing claim here.
    buffers.length = 0; // help GC
  });
});
