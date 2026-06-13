// Foundation-completeness: cross-tenant isolation on the tickets table.
//
// tickets FORCEd RLS from the start but its policy used the fail-OPEN
// `current_setting('app.current_tenant_id', true)::uuid` expression — the
// same class of bug as the fsm_* hole (GAP-F-004). That form returns NULL
// when tenant context is unset, so the predicate silently became
// `tenant_id = NULL` rather than RAISEing, masking a missing-context bug.
//
// The 20260613102802_tickets_rls_fail_closed migration recreates the
// policy on the fail-closed public.app_current_tenant_id() function with
// explicit USING + WITH CHECK. These tests mirror fsm-rls.test.ts and run
// against a real Postgres connected as the application role — the
// regression guard for the cross-tenant hole.

import { afterAll, describe, expect, it } from 'vitest';
import { closePool } from '../../../src/persistence/pool.js';
import { withTenant } from '../../../src/persistence/tenant-context.js';
import { createTestTenant, registerTestHooks } from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closePool();
});

describe('row-level security: tickets write isolation', () => {
  it('rejects INSERT into tickets with a foreign tenant_id', async () => {
    const tenantA = await createTestTenant('A');
    const tenantB = await createTestTenant('B');

    // Under tenant A's context, try to write a ticket owned by tenant B.
    // The WITH CHECK clause (tenant_id = app_current_tenant_id()) rejects it.
    await expect(
      withTenant(tenantA.id, async (client) =>
        client.query(`INSERT INTO tickets (tenant_id, title) VALUES ($1, 'foreign ticket')`, [
          tenantB.id,
        ]),
      ),
    ).rejects.toThrow();
  });
});

describe('row-level security: tickets read isolation', () => {
  it('tenant A cannot see tenant B tickets', async () => {
    const tenantA = await createTestTenant('A');
    const tenantB = await createTestTenant('B');

    // Seed a ticket for tenant B under B's own context.
    await withTenant(tenantB.id, async (client) => {
      await client.query(`INSERT INTO tickets (tenant_id, title) VALUES ($1, 'B private ticket')`, [
        tenantB.id,
      ]);
    });

    // Tenant A must see zero of tenant B's tickets.
    const aSees = await withTenant(tenantA.id, async (client) => {
      const r = await client.query<{ n: string }>('SELECT count(*)::text AS n FROM tickets');
      return r.rows[0]?.n;
    });
    expect(aSees).toBe('0');

    // Sanity: tenant B sees its own ticket (the seed landed).
    const bSees = await withTenant(tenantB.id, async (client) => {
      const r = await client.query<{ n: string }>('SELECT count(*)::text AS n FROM tickets');
      return r.rows[0]?.n;
    });
    expect(bSees).toBe('1');
  });

  it('a query with NO tenant context RAISEs rather than silently returning empty (fail-closed)', async () => {
    const tenantB = await createTestTenant('B');
    await withTenant(tenantB.id, async (client) => {
      await client.query(`INSERT INTO tickets (tenant_id, title) VALUES ($1, 'B ticket')`, [
        tenantB.id,
      ]);
    });

    // A raw connection from the pool with app.current_tenant_id UNSET must
    // RAISE (the fail-closed function), proving the policy is no longer the
    // old fail-OPEN current_setting(...) form (which would have returned an
    // empty result set instead of erroring).
    const pool = (await import('../../../src/persistence/pool.js')).getPool();
    const client = await pool.connect();
    try {
      await expect(client.query('SELECT * FROM tickets')).rejects.toThrow(
        /tenant context required/,
      );
    } finally {
      client.release();
    }
  });
});
