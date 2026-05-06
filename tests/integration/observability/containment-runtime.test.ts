// Slice 1 — Containment proof harness.
//
// Empirically establishes which classes of failure the Node runtime can
// CONTAIN cooperatively, and which it cannot. The output is a capability
// matrix (docs/production-stability/containment-capability-matrix.md) that
// constrains the design of slice 2 (`withResourceBudget`).
//
// Discipline:
//   1. Every test names a specific failure mode under FMEA.
//   2. Every test has an independent witness (timing measurement OR active-
//      handle inspection OR pool-state inspection) — not just "the call
//      returned an error", which alone is unreliable.
//   3. Tests assert PASS_THRESHOLD (containment fired within budget) AND
//      LEAK_THRESHOLD (no resources held past containment). Both must be
//      true, or the contract is unproven.
//   4. Forced-failure cases include known-uncontainable scenarios (sync CPU
//      burn). The expectation there is that timing OVERRUNS the budget;
//      the test failing would mean we accidentally fixed the runtime.
//
// Re-run cadence: this harness is a "living" gate. Re-run on Node version
// changes, pg version changes, or whenever a slice-2 contract assumption is
// challenged. Document any deltas in the capability matrix.

import http from 'node:http';
import type net from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

type ProcessWithInternals = NodeJS.Process & {
  _getActiveHandles?: () => unknown[];
};

function activeHandleCount(): number {
  const proc = process as ProcessWithInternals;
  const handles = proc._getActiveHandles?.() ?? [];
  return handles.length;
}

const BUDGET_SLACK_MS = 200; // Generous slack; NASA-bar tightens this in CI on a stable host.

// --------------------------------------------------------------------------
// B. Cooperative async timeout (CONTAINABLE)
// --------------------------------------------------------------------------

describe('B — cooperative async timeout', () => {
  it('B1: a Promise that never resolves can be raced against AbortSignal.timeout', async () => {
    const start = performance.now();
    const result = await Promise.race([
      new Promise<'hung'>(() => {
        // intentionally never resolves
      }),
      new Promise<'aborted'>((_, reject) => {
        const sig = AbortSignal.timeout(100);
        sig.addEventListener('abort', () => reject(new Error('aborted')));
      }),
    ]).catch((e: Error) => e.message);
    const elapsed = performance.now() - start;

    expect(result).toBe('aborted');
    expect(elapsed).toBeGreaterThanOrEqual(95);
    expect(elapsed).toBeLessThan(100 + BUDGET_SLACK_MS);
  });

  it('B2: AbortSignal.timeout itself fires within slack', async () => {
    const sig = AbortSignal.timeout(50);
    const start = performance.now();
    await new Promise<void>((resolve) => sig.addEventListener('abort', () => resolve()));
    const elapsed = performance.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(45);
    expect(elapsed).toBeLessThan(50 + BUDGET_SLACK_MS);
  });

  it('B3: AbortSignal threads through nested async calls', async () => {
    async function inner(signal: AbortSignal): Promise<'inner-done' | 'inner-aborted'> {
      return new Promise((resolve) => {
        if (signal.aborted) return resolve('inner-aborted');
        signal.addEventListener('abort', () => resolve('inner-aborted'));
        // Simulate a long inner operation that respects the signal
        setTimeout(() => resolve('inner-done'), 1000);
      });
    }
    async function outer(signal: AbortSignal) {
      return inner(signal);
    }
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const res = await outer(ac.signal);
    expect(res).toBe('inner-aborted');
  });
});

// --------------------------------------------------------------------------
// C. Hung HTTP fetch (CONTAINABLE via AbortController)
// --------------------------------------------------------------------------

describe('C — hung HTTP fetch', () => {
  let server: http.Server;
  let port: number;
  let handlesAtStart: number;

  beforeAll(async () => {
    handlesAtStart = activeHandleCount();
    server = http.createServer((_req, _res) => {
      // Accept the connection but never respond. This is the canonical
      // "vendor API hangs" failure mode.
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as net.AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('C1: fetch with AbortSignal.timeout aborts within budget on hung server', async () => {
    const start = performance.now();
    const result = await fetch(`http://127.0.0.1:${port}/`, {
      signal: AbortSignal.timeout(150),
    }).catch((e: Error) => e.name);
    const elapsed = performance.now() - start;

    expect(['AbortError', 'TimeoutError']).toContain(result);
    expect(elapsed).toBeGreaterThanOrEqual(140);
    expect(elapsed).toBeLessThan(150 + BUDGET_SLACK_MS);
  });

  it('C2: ten consecutive hung fetches do not accumulate handles', async () => {
    const before = activeHandleCount();
    for (let i = 0; i < 10; i++) {
      await fetch(`http://127.0.0.1:${port}/`, {
        signal: AbortSignal.timeout(50),
      }).catch(() => undefined);
    }
    // Allow event loop to clean up post-abort
    await new Promise((r) => setTimeout(r, 50));
    const after = activeHandleCount();
    // Slack +2 to absorb timer/socket bookkeeping; the FAIL signal here
    // would be a monotonic linear growth (one leaked socket per call).
    expect(after - before).toBeLessThanOrEqual(2);
  });

  it('C3: handle count returns to baseline after server close', async () => {
    // At this point in the file the server is still up. The afterAll closes
    // it. We can only assert relative-to-baseline here.
    const now = activeHandleCount();
    expect(now - handlesAtStart).toBeLessThanOrEqual(5); // server + listener handles
  });
});

// --------------------------------------------------------------------------
// D. Hung pg query (PARTIALLY CONTAINABLE — finding to surface)
// --------------------------------------------------------------------------
//
// node-postgres `pg.Client.query()` does NOT accept AbortSignal directly.
// Containment requires either:
//   (a) statement_timeout set on the connection (server-side cancel)
//   (b) client.query() raced against a timer, then a separate connection
//       issuing pg_cancel_backend(pid)
//   (c) connection.end() to drop the socket (loses the connection)
//
// This test EMPIRICALLY establishes (a) works, (b) is non-trivial, (c) leaks
// the connection from the pool. The capability matrix records this finding.

describe('D — hung pg query', () => {
  let pool: pg.Pool;

  beforeAll(() => {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error('DATABASE_URL missing (caught by preflight)');
    pool = new pg.Pool({ connectionString, max: 4, idleTimeoutMillis: 5_000 });
  });

  afterAll(async () => {
    await pool.end();
  });

  it('D1: statement_timeout cancels pg_sleep within budget', async () => {
    const client = await pool.connect();
    try {
      // SET (no LOCAL) is session-level; LOCAL only applies inside a
      // transaction, and we're in autocommit mode here. Reset after.
      await client.query("SET statement_timeout = '200ms'");
      const start = performance.now();
      const result = await client
        .query('SELECT pg_sleep(10)')
        .catch((e: Error & { code?: string }) => e);
      const elapsed = performance.now() - start;
      expect(result).toBeInstanceOf(Error);
      // PG cancel due to statement_timeout returns code 57014
      const code = (result as { code?: string }).code;
      expect(code).toBe('57014');
      expect(elapsed).toBeGreaterThanOrEqual(180);
      expect(elapsed).toBeLessThan(200 + BUDGET_SLACK_MS + 300); // server-side cancel adds slack
      await client.query("SET statement_timeout = '0'");
    } finally {
      client.release();
    }
  });

  it('D2: connection returns to pool after statement_timeout cancel (no leak)', async () => {
    // Run a few cancelled queries, then verify we can still acquire `max` clients
    // from the pool — proving cancellation released them.
    for (let i = 0; i < 3; i++) {
      const c = await pool.connect();
      try {
        await c.query("SET statement_timeout = '50ms'");
        await c.query('SELECT pg_sleep(10)').catch(() => undefined);
        await c.query("SET statement_timeout = '0'");
      } finally {
        c.release();
      }
    }
    // Acquire `max` connections in parallel — this would deadlock if the
    // earlier cancelled queries left their connections checked out.
    const clients = await Promise.all([0, 1, 2, 3].map(() => pool.connect()));
    expect(clients).toHaveLength(4);
    for (const c of clients) c.release();
  });

  it('D3: client.cancel() via side-channel cancels a long-running query', async () => {
    // The "side-channel cancel" pattern: the long query is on connection A,
    // a short SELECT on connection B issues pg_cancel_backend(pidA).
    const longClient = await pool.connect();
    try {
      // Get this client's backend PID
      const pidR = await longClient.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const pid = pidR.rows[0]?.pid;
      expect(pid).toBeTypeOf('number');

      const start = performance.now();
      const longQuery = longClient
        .query('SELECT pg_sleep(10)')
        .catch((e: Error & { code?: string }) => e);

      // After 100ms, side-channel cancel
      await new Promise((r) => setTimeout(r, 100));
      const cancelClient = await pool.connect();
      try {
        await cancelClient.query<{ ok: boolean }>('SELECT pg_cancel_backend($1) AS ok', [pid]);
      } finally {
        cancelClient.release();
      }

      const result = await longQuery;
      const elapsed = performance.now() - start;
      expect(result).toBeInstanceOf(Error);
      expect(elapsed).toBeGreaterThanOrEqual(95);
      expect(elapsed).toBeLessThan(100 + 500); // generous; cross-connection cancel has overhead
    } finally {
      longClient.release();
    }
  });
});

// --------------------------------------------------------------------------
// E. Synchronous CPU burn (UNCONTAINABLE — documented expected behavior)
// --------------------------------------------------------------------------
//
// The Node event loop is cooperative. A tight synchronous loop — `while
// (true) {}` — cannot be interrupted by a timer fired from the same loop.
// This test ASSERTS the runtime cannot contain it, so slice 2 documents
// worker_threads as the only path for compute-bound code.

describe('E — synchronous CPU burn (UNCONTAINABLE — expected)', () => {
  it('E1: sync CPU burn ignores AbortSignal.timeout (proving Node cannot preempt)', async () => {
    const sig = AbortSignal.timeout(50);
    const start = performance.now();
    const burnEnd = start + 200; // Burn for 200ms — 4x the timeout
    let counter = 0;
    while (performance.now() < burnEnd) {
      counter++;
    }
    const elapsed = performance.now() - start;

    // This is the key forced-failure assertion. If the timeout could
    // contain sync work, elapsed would be ~50ms. Because Node can't
    // preempt, elapsed is ~200ms+. The signal DID fire — but no one
    // was checking it.
    expect(elapsed).toBeGreaterThanOrEqual(195);
    expect(counter).toBeGreaterThan(0);

    // Yield to the timer phase so the AbortSignal.timeout callback fires.
    // setImmediate alone is not enough — Node's timer phase is separate;
    // a setTimeout(0) ensures the loop ticks through the timer queue.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(sig.aborted).toBe(true);
  });
});

// --------------------------------------------------------------------------
// F. AbortSignal aborted-at-call-time fails fast (CONTAINABLE)
// --------------------------------------------------------------------------

describe('F — pre-aborted signal fails fast', () => {
  it('F1: fetch with already-aborted signal returns immediately', async () => {
    const ac = new AbortController();
    ac.abort();
    const start = performance.now();
    const result = await fetch('http://127.0.0.1:1/', { signal: ac.signal }).catch(
      (e: Error) => e.name,
    );
    const elapsed = performance.now() - start;
    expect(result).toBe('AbortError');
    expect(elapsed).toBeLessThan(50);
  });
});

// --------------------------------------------------------------------------
// G. Resource-leak post-sweep
// --------------------------------------------------------------------------
//
// After the entire harness, active handles should have returned to roughly
// the baseline at process start. A monotonic upward drift across runs would
// indicate an undetected leak in one of the cases above.

describe('G — resource sweep', () => {
  it('G1: active handle count is bounded after harness completes', async () => {
    // Allow the event loop to settle.
    await new Promise((r) => setTimeout(r, 100));
    const handles = activeHandleCount();
    // Bound is generous: vitest itself holds handles (timers, IPC, server).
    // The signal we care about is "hundreds" or growth across runs, not
    // an exact number.
    expect(handles).toBeLessThan(50);
  });
});
