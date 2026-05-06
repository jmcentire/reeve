// Preflight: verifies the test environment itself BEFORE any substantive
// integration test runs. This file's directory name (`_preflight`) sorts
// alphabetically before letters in ASCII, so vitest executes it first within
// the integration project (with fileParallelism=false + singleFork=true).
//
// Purpose: separate "the test infrastructure is broken" signal from "the code
// under test is broken" signal. A failed preflight test means the harness
// itself is misconfigured — DB unreachable, env vars missing, Node missing
// expected globals. Operators should not interpret a failed preflight as a
// code regression.
//
// Discipline reference: docs/production-stability-roadmap.md slice 0 +
// cross-cutting principle 2.

import pg from 'pg';
import { describe, expect, it } from 'vitest';

// AUTH_DATABASE_URL falls back to a Mac-superuser connection in dev/test
// (see src/persistence/auth-pool.ts) — so we treat it as optional in the
// preflight env-var check. The DB-reachable test below verifies the
// connection actually works.
const REQUIRED_ENV_VARS = ['DATABASE_URL'] as const;

const TESTING_INFRA_NODE_MAJOR_MIN = 20;

describe('preflight — node runtime', () => {
  it('node major version is >= 20 (AbortSignal.timeout, fetch, pg signals all need it)', () => {
    const major = Number(process.versions.node.split('.')[0]);
    expect(major).toBeGreaterThanOrEqual(TESTING_INFRA_NODE_MAJOR_MIN);
  });

  it('AbortController and AbortSignal are global', () => {
    expect(typeof AbortController).toBe('function');
    expect(typeof AbortSignal).toBe('function');
    const ac = new AbortController();
    expect(ac.signal.aborted).toBe(false);
    ac.abort();
    expect(ac.signal.aborted).toBe(true);
  });

  it('AbortSignal.timeout exists (slice 2 primitives depend on this)', () => {
    expect(typeof AbortSignal.timeout).toBe('function');
    const sig = AbortSignal.timeout(5);
    expect(sig).toBeInstanceOf(AbortSignal);
  });

  it('global fetch exists (slice 3 control-port client depends on this)', () => {
    expect(typeof globalThis.fetch).toBe('function');
  });

  it('performance.now() is monotonic (timing witnesses depend on this)', () => {
    const a = performance.now();
    const b = performance.now();
    expect(b).toBeGreaterThanOrEqual(a);
  });

  it('process._getActiveHandles is callable (resource-leak detector depends on this)', () => {
    type ProcessWithInternals = NodeJS.Process & {
      _getActiveHandles?: () => unknown[];
    };
    const proc = process as ProcessWithInternals;
    expect(typeof proc._getActiveHandles).toBe('function');
    const handles = proc._getActiveHandles?.();
    expect(Array.isArray(handles)).toBe(true);
  });
});

describe('preflight — environment variables', () => {
  for (const name of REQUIRED_ENV_VARS) {
    it(`${name} is set`, () => {
      const v = process.env[name];
      expect(v, `Env var ${name} is missing. Source ~/.profile or check .env.test.`).toBeTruthy();
      expect(v?.startsWith('postgres://') || v?.startsWith('postgresql://')).toBe(true);
    });
  }
});

describe('preflight — postgres reachable', () => {
  it('DATABASE_URL connects and answers SELECT 1', async () => {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('preflight: DATABASE_URL missing (caught by env-var test above)');
    const client = new pg.Client({ connectionString: url });
    try {
      await client.connect();
      const r = await client.query<{ one: number }>('SELECT 1::int AS one');
      expect(r.rows[0]?.one).toBe(1);
    } finally {
      await client.end();
    }
  });

  it('AUTH_DATABASE_URL (if set) connects and answers SELECT 1', async () => {
    const url = process.env.AUTH_DATABASE_URL;
    if (!url) {
      // The auth pool falls back to the Mac-superuser connection in dev/test;
      // skip the round-trip rather than fail.
      return;
    }
    const client = new pg.Client({ connectionString: url });
    try {
      await client.connect();
      const r = await client.query<{ one: number }>('SELECT 1::int AS one');
      expect(r.rows[0]?.one).toBe(1);
    } finally {
      await client.end();
    }
  });

  it('test DB has expected schema (migrations applied)', async () => {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('preflight: DATABASE_URL missing');
    const client = new pg.Client({ connectionString: url });
    try {
      await client.connect();
      // A handful of tables that any sane reeve test DB must have.
      // If any are missing, migrations didn't run.
      const required = ['tenants', 'operators', 'events', 'actions', 'conversations'];
      const r = await client.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
        [required],
      );
      const found = new Set(r.rows.map((row) => row.table_name));
      const missing = required.filter((t) => !found.has(t));
      expect(missing, `Missing tables: ${missing.join(', ')}. Run \`make migrate-test\`.`).toEqual(
        [],
      );
    } finally {
      await client.end();
    }
  });
});

describe('preflight — vitest framework sanity', () => {
  it('expect.toBe matches identity', () => {
    expect(1).toBe(1);
  });

  it('async assertions resolve', async () => {
    await expect(Promise.resolve(42)).resolves.toBe(42);
  });

  it('rejection assertions catch errors', async () => {
    await expect(Promise.reject(new Error('expected'))).rejects.toThrow('expected');
  });
});
