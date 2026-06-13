// GAP-F-004: cross-tenant leak on the fsm_* correlation tables.
//
// fsm_connections, fsm_customers and fsm_jobs were created with ENABLE (not
// FORCE) ROW LEVEL SECURITY and a fail-OPEN policy expression
// (current_setting('app.current_tenant_id', true)::uuid). Because the
// application role owns these tables in the dev/test stub, RLS was bypassed
// entirely — cross-tenant READ and WRITE both worked, demonstrated live.
//
// The 20260613075500_fsm_force_rls migration adds FORCE ROW LEVEL SECURITY
// and recreates each policy with the fail-closed public.app_current_tenant_id()
// function plus an explicit WITH CHECK for write isolation.
//
// These tests mirror tests/integration/persistence/rls.test.ts and run
// against a real Postgres connected as the application role. They are the
// regression guard for the demonstrated cross-tenant hole.

import { afterAll, describe, expect, it } from 'vitest';
import { createCustomer } from '../../../src/persistence/customers.js';
import { closePool } from '../../../src/persistence/pool.js';
import { withTenant } from '../../../src/persistence/tenant-context.js';
import { createTestTenant, registerTestHooks } from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closePool();
});

describe('row-level security: fsm_* write isolation (GAP-F-004)', () => {
  it('rejects INSERT into fsm_connections with a foreign tenant_id', async () => {
    const tenantA = await createTestTenant('A');
    const tenantB = await createTestTenant('B');

    // Under tenant A's context, try to write a row owned by tenant B.
    // The WITH CHECK clause (tenant_id = app_current_tenant_id()) rejects it.
    await expect(
      withTenant(tenantA.id, async (client) =>
        client.query(
          `INSERT INTO fsm_connections (tenant_id, fsm_provider, auth_mode)
           VALUES ($1, 'housecallpro', 'api_key')`,
          [tenantB.id],
        ),
      ),
    ).rejects.toThrow();
  });

  it('rejects INSERT into fsm_customers with a foreign tenant_id', async () => {
    const tenantA = await createTestTenant('A');
    const tenantB = await createTestTenant('B');

    // A real customer in tenant B satisfies the FK so the only thing that
    // can reject the insert is the RLS WITH CHECK on tenant_id.
    const customerB = await createCustomer(tenantB.id, { displayName: 'Tenant B Customer' });

    await expect(
      withTenant(tenantA.id, async (client) =>
        client.query(
          `INSERT INTO fsm_customers (reeve_customer_id, tenant_id, fsm_provider, fsm_customer_id)
           VALUES ($1, $2, 'housecallpro', 'hcp-cust-1')`,
          [customerB.id, tenantB.id],
        ),
      ),
    ).rejects.toThrow();
  });

  it('rejects INSERT into fsm_jobs with a foreign tenant_id', async () => {
    const tenantA = await createTestTenant('A');
    const tenantB = await createTestTenant('B');

    await expect(
      withTenant(tenantA.id, async (client) =>
        client.query(
          `INSERT INTO fsm_jobs (tenant_id, fsm_provider, fsm_job_id)
           VALUES ($1, 'housecallpro', 'hcp-job-1')`,
          [tenantB.id],
        ),
      ),
    ).rejects.toThrow();
  });
});

describe('row-level security: fsm_* read isolation (GAP-F-004)', () => {
  it('tenant A cannot see tenant B fsm_connections / fsm_customers / fsm_jobs', async () => {
    const tenantA = await createTestTenant('A');
    const tenantB = await createTestTenant('B');

    // Seed each fsm_* table for tenant B (each insert under B's own context).
    const customerB = await createCustomer(tenantB.id, { displayName: 'Tenant B Customer' });
    await withTenant(tenantB.id, async (client) => {
      await client.query(
        `INSERT INTO fsm_connections (tenant_id, fsm_provider, auth_mode)
         VALUES ($1, 'housecallpro', 'api_key')`,
        [tenantB.id],
      );
      await client.query(
        `INSERT INTO fsm_customers (reeve_customer_id, tenant_id, fsm_provider, fsm_customer_id)
         VALUES ($1, $2, 'housecallpro', 'hcp-cust-B')`,
        [customerB.id, tenantB.id],
      );
      await client.query(
        `INSERT INTO fsm_jobs (tenant_id, fsm_provider, fsm_job_id)
         VALUES ($1, 'housecallpro', 'hcp-job-B')`,
        [tenantB.id],
      );
    });

    // Tenant A must see zero of tenant B's rows in every fsm_* table.
    const counts = await withTenant(tenantA.id, async (client) => {
      const conns = await client.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM fsm_connections',
      );
      const custs = await client.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM fsm_customers',
      );
      const jobs = await client.query<{ n: string }>('SELECT count(*)::text AS n FROM fsm_jobs');
      return {
        connections: conns.rows[0]?.n,
        customers: custs.rows[0]?.n,
        jobs: jobs.rows[0]?.n,
      };
    });

    expect(counts.connections).toBe('0');
    expect(counts.customers).toBe('0');
    expect(counts.jobs).toBe('0');

    // And tenant B sees its own rows (sanity: the seed actually landed).
    const bSees = await withTenant(tenantB.id, async (client) => {
      const conns = await client.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM fsm_connections',
      );
      return conns.rows[0]?.n;
    });
    expect(bSees).toBe('1');
  });
});
