// RLS meta-guard: the invariant that would have caught GAP-F-004.
//
// Every base table that carries a `tenant_id` column is, by default,
// tenant-scoped business data and MUST be protected by row-level security
// that is (a) ENABLED, (b) FORCED (so even a table-owning role is subject to
// it — the dev/test stub owns its tables as `reeve`), and (c) backed by at
// least one tenant policy that uses the fail-closed public.app_current_tenant_id()
// function.
//
// GAP-F-004 was exactly a violation of this: fsm_connections / fsm_customers
// / fsm_jobs had ENABLE but not FORCE, and used the fail-OPEN
// current_setting(...) expression. This test is the structural guard that
// makes that class of hole impossible to merge again, and pre-empts the
// GAP-F-015 RLS-meta test.
//
// Runs against a real Postgres (read-only catalog inspection) — no mocks.

import { afterAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../../../src/persistence/pool.js';

afterAll(async () => {
  await closePool();
});

// Intentionally-exempt infra tables. Each has a `tenant_id` column for
// optional attribution, but is NOT tenant-scoped business data, so it is
// deliberately outside the tenant-RLS regime. Every entry is justified;
// adding a table here is a deliberate, reviewable act.
//
//   auth_events         — auth-flow audit log written outside any tenant
//                         context (signup, login to unknown emails). Accessed
//                         ONLY via the privileged auth pool (reeve_auth,
//                         BYPASSRLS). tenant_id is nullable attribution.
//                         (20260427211400_auth_events: "No RLS — accessed
//                         only via the privileged auth pool.")
//   contract_violations — runtime contract-violation observability. tenant_id
//                         is optional attribution; written by infra paths,
//                         pruned by cron. (20260506051358)
//   operation_manifest  — irreversible-operation manifest (infra/containment).
//                         tenant_id nullable. (20260506035800)
//   tessera_receipts    — external attestation receipts for the event chain
//                         (infra/observability). tenant_id nullable.
//                         (20260506172910)
//   trace_samples       — sampled trace records (observability). tenant_id
//                         nullable. (20260506053857)
const RLS_EXEMPT_TENANT_TABLES: ReadonlySet<string> = new Set([
  'auth_events',
  'contract_violations',
  'operation_manifest',
  'tessera_receipts',
  'trace_samples',
]);

interface TenantTableRls {
  readonly relname: string;
  readonly rls_enabled: boolean;
  readonly rls_forced: boolean;
  readonly has_tenant_policy: boolean;
}

describe('RLS meta-guard: every tenant_id table is force-RLS-protected', () => {
  it('all non-exempt tenant_id base tables have ENABLE + FORCE RLS and a tenant policy', async () => {
    const pool = getPool();
    const client = await pool.connect();
    let rows: readonly TenantTableRls[];
    try {
      const result = await client.query<TenantTableRls>(
        `SELECT
           c.relname,
           c.relrowsecurity AS rls_enabled,
           c.relforcerowsecurity AS rls_forced,
           EXISTS (
             SELECT 1
               FROM pg_policy p
              WHERE p.polrelid = c.oid
                -- A "tenant policy": its USING or WITH CHECK expression
                -- references the fail-closed tenant function. This rejects
                -- the old fail-OPEN current_setting(...) shape that caused
                -- GAP-F-004.
                -- Match the fail-CLOSED function CALL app_current_tenant_id()
                -- via POSIX regex. A plain LIKE '%app_current_tenant_id%' is
                -- WRONG: in LIKE the underscore is a single-char wildcard, so
                -- that pattern also matches the raw fail-OPEN setting name
                -- 'app.current_tenant_id' (the '_' matching the '.'), which
                -- would let a fail-open policy falsely satisfy this guard. The
                -- regex treats '_' literally and requires the '()' call, so the
                -- raw current_setting('app.current_tenant_id', true) form does
                -- NOT match. Regression-tested below.
                AND (
                  pg_get_expr(p.polqual, p.polrelid) ~ 'app_current_tenant_id\(\)'
                  OR pg_get_expr(p.polwithcheck, p.polrelid) ~ 'app_current_tenant_id\(\)'
                )
           ) AS has_tenant_policy
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relkind = 'r'
           AND EXISTS (
             SELECT 1
               FROM information_schema.columns col
              WHERE col.table_schema = 'public'
                AND col.table_name = c.relname
                AND col.column_name = 'tenant_id'
           )
         ORDER BY c.relname`,
      );
      rows = result.rows;
    } finally {
      client.release();
    }

    // Sanity: the scan must find the core business tables, otherwise the
    // query is broken and the guard is vacuously passing.
    const names = new Set(rows.map((r) => r.relname));
    expect(names.has('customers')).toBe(true);
    expect(names.has('events')).toBe(true);
    expect(names.has('fsm_jobs')).toBe(true);

    const offenders = rows
      .filter((r) => !RLS_EXEMPT_TENANT_TABLES.has(r.relname))
      .filter((r) => !(r.rls_enabled && r.rls_forced && r.has_tenant_policy))
      .map((r) => ({
        table: r.relname,
        rls_enabled: r.rls_enabled,
        rls_forced: r.rls_forced,
        has_tenant_policy: r.has_tenant_policy,
      }));

    const offenderMsg = `Tables with a tenant_id column but missing ENABLE+FORCE RLS or a fail-closed tenant policy (add to RLS_EXEMPT_TENANT_TABLES only with justification): ${JSON.stringify(offenders)}`;
    expect(offenders, offenderMsg).toEqual([]);
  });

  it('NO tenant-table policy uses the fail-OPEN current_setting(...true...) form', async () => {
    // Stronger than has_tenant_policy above (which only requires that AT
    // LEAST ONE policy reference the fail-closed function): here every
    // policy on every non-exempt tenant table is inspected, and ANY whose
    // qual or WITH-CHECK references the fail-OPEN
    // current_setting('app.current_tenant_id', true) shape — OR fails to
    // reference the fail-closed public.app_current_tenant_id() at all — is
    // an offender. This is what catches a future fail-open policy (the
    // tickets hole) that the table-level structural check would miss: a
    // table can be ENABLE+FORCE with a policy and STILL be fail-open in
    // its expression.
    const pool = getPool();
    const client = await pool.connect();
    let rows: ReadonlyArray<{
      relname: string;
      polname: string;
      qual: string | null;
      withcheck: string | null;
    }>;
    try {
      const result = await client.query<{
        relname: string;
        polname: string;
        qual: string | null;
        withcheck: string | null;
      }>(
        `SELECT
           c.relname,
           p.polname,
           pg_get_expr(p.polqual, p.polrelid)      AS qual,
           pg_get_expr(p.polwithcheck, p.polrelid) AS withcheck
         FROM pg_policy p
         JOIN pg_class c     ON c.oid = p.polrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND EXISTS (
             SELECT 1
               FROM information_schema.columns col
              WHERE col.table_schema = 'public'
                AND col.table_name = c.relname
                AND col.column_name = 'tenant_id'
           )
         ORDER BY c.relname, p.polname`,
      );
      rows = result.rows;
    } finally {
      client.release();
    }

    // Sanity: the scan must find the known tenant policies, else the query
    // is broken and the guard is vacuously passing. tickets is the table
    // this strengthening was written for.
    const tables = new Set(rows.map((r) => r.relname));
    expect(tables.has('tickets')).toBe(true);
    expect(tables.has('customers')).toBe(true);

    // A policy expression is fail-OPEN if it consults
    // current_setting('app.current_tenant_id', ... true ...) directly,
    // which returns NULL (no raise) when context is unset. The canonical
    // safe form calls public.app_current_tenant_id(), which RAISEs.
    const failOpen = /current_setting\(\s*'app\.current_tenant_id'.*,\s*true\s*\)/i;
    const failClosed = /app_current_tenant_id\(\)/i;

    const offenders = rows
      .filter((r) => !RLS_EXEMPT_TENANT_TABLES.has(r.relname))
      .map((r) => {
        const exprs = [r.qual, r.withcheck].filter((e): e is string => e !== null);
        const usesFailOpen = exprs.some((e) => failOpen.test(e));
        // Every tenant-scoping expression present must reference the
        // fail-closed function. (A policy may legitimately have only a
        // qual or only a with-check; whichever is present must be safe.)
        const allFailClosed = exprs.length > 0 && exprs.every((e) => failClosed.test(e));
        const ok = !usesFailOpen && allFailClosed;
        return { ok, table: r.relname, policy: r.polname, qual: r.qual, withcheck: r.withcheck };
      })
      .filter((r) => !r.ok)
      .map(({ ok: _ok, ...rest }) => rest);

    const offenderMsg = `Tenant-table policies that are fail-OPEN (use current_setting(...,true)) or do not reference the fail-closed public.app_current_tenant_id(): ${JSON.stringify(offenders)}`;
    expect(offenders, offenderMsg).toEqual([]);
  });

  it('every exempt table still actually exists and carries a tenant_id column (no stale allowlist)', async () => {
    const pool = getPool();
    const client = await pool.connect();
    try {
      const result = await client.query<{ relname: string }>(
        `SELECT c.relname
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND c.relkind = 'r'
            AND EXISTS (
              SELECT 1
                FROM information_schema.columns col
               WHERE col.table_schema = 'public'
                 AND col.table_name = c.relname
                 AND col.column_name = 'tenant_id'
            )`,
      );
      const tenantTables = new Set(result.rows.map((r) => r.relname));
      const stale = [...RLS_EXEMPT_TENANT_TABLES].filter((t) => !tenantTables.has(t));
      expect(stale, `Stale RLS exemptions (table gone or lost tenant_id): ${stale}`).toEqual([]);
    } finally {
      client.release();
    }
  });

  it('the tenant-policy predicate accepts the fail-CLOSED function but REJECTS the raw fail-OPEN setting (regression: LIKE-underscore wildcard)', async () => {
    // The has_tenant_policy predicate must accept ONLY the fail-closed
    // app_current_tenant_id() function call — never the raw fail-OPEN
    // current_setting('app.current_tenant_id', true) form. The original guard
    // used LIKE '%app_current_tenant_id%'; because '_' is a single-char
    // wildcard in LIKE, that pattern ALSO matched 'app.current_tenant_id' (the
    // '_' matching the '.'), so a fail-open policy would have FALSELY satisfied
    // the guard. We feed both canonical rendered policy expressions through the
    // OLD LIKE and the NEW regex and prove the regex closes the hole.
    const pool = getPool();
    const client = await pool.connect();
    try {
      const result = await client.query<{
        shape: string;
        old_like: boolean;
        new_regex: boolean;
      }>(
        `SELECT
           shape,
           expr LIKE '%app_current_tenant_id%' AS old_like,
           expr ~ 'app_current_tenant_id\\(\\)' AS new_regex
         FROM (VALUES
           ('fail_closed', '(tenant_id = app_current_tenant_id())'),
           ('fail_open',   '(tenant_id = (current_setting(''app.current_tenant_id''::text, true))::uuid)')
         ) AS t(shape, expr)`,
      );
      const byShape = new Map(result.rows.map((r) => [r.shape, r]));

      // Fail-closed function call: satisfies the guard (it always did).
      expect(byShape.get('fail_closed')?.new_regex).toBe(true);

      // Fail-OPEN raw setting: the OLD LIKE FALSELY matched it (the bug)...
      expect(byShape.get('fail_open')?.old_like).toBe(true);
      // ...but the NEW regex correctly REJECTS it (the fix).
      expect(byShape.get('fail_open')?.new_regex).toBe(false);
    } finally {
      client.release();
    }
  });
});
