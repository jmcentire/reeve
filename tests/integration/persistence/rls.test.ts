// Row-level-security verification. These tests are the most-important
// invariants in reeve's architecture: cross-tenant data leakage is the
// single failure mode that ends the product instantly. The tests run
// against a real Postgres with RLS enabled and forced.

import { afterAll, describe, expect, it } from 'vitest';
import {
  createCustomer,
  getCustomerById,
  listCustomers,
} from '../../../src/persistence/customers.js';
import { closePool, getPool } from '../../../src/persistence/pool.js';
import { withSystem, withTenant } from '../../../src/persistence/tenant-context.js';
import { createTestTenant, registerTestHooks } from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closePool();
});

describe('row-level security: app_current_tenant_id() function', () => {
  it('raises a clear error when tenant context is not set', async () => {
    await expect(
      withSystem(async (client) => client.query('SELECT app_current_tenant_id()')),
    ).rejects.toThrow(/tenant context required/);
  });

  it('returns the configured tenant id when context is set', async () => {
    const tenant = await createTestTenant();
    const result = await withTenant(tenant.id, async (client) =>
      client.query<{ tenant_id: string }>('SELECT app_current_tenant_id() AS tenant_id'),
    );
    expect(result.rows[0]?.tenant_id).toBe(tenant.id);
  });
});

describe('row-level security: queries without tenant context fail', () => {
  it('SELECT on tenants without context raises tenant-context error', async () => {
    await expect(
      withSystem(async (client) => client.query('SELECT * FROM tenants')),
    ).rejects.toThrow(/tenant context required/);
  });

  it('SELECT on customers without context raises tenant-context error', async () => {
    await expect(
      withSystem(async (client) => client.query('SELECT * FROM customers')),
    ).rejects.toThrow(/tenant context required/);
  });

  it('SELECT on operators without context raises tenant-context error', async () => {
    await expect(
      withSystem(async (client) => client.query('SELECT * FROM operators')),
    ).rejects.toThrow(/tenant context required/);
  });

  it('SELECT on signet_vault_stub without context raises tenant-context error', async () => {
    await expect(
      withSystem(async (client) => client.query('SELECT * FROM signet_vault_stub')),
    ).rejects.toThrow(/tenant context required/);
  });
});

describe('row-level security: tenant cannot see other tenants data', () => {
  it('customers created in tenant A are invisible to tenant B', async () => {
    const tenantA = await createTestTenant('A');
    const tenantB = await createTestTenant('B');

    const customerA = await createCustomer(tenantA.id, { displayName: 'Tenant A Customer' });
    const customerB = await createCustomer(tenantB.id, { displayName: 'Tenant B Customer' });

    const fromA = await listCustomers(tenantA.id);
    const fromB = await listCustomers(tenantB.id);

    expect(fromA.map((c) => c.id)).toEqual([customerA.id]);
    expect(fromB.map((c) => c.id)).toEqual([customerB.id]);

    expect(await getCustomerById(tenantA.id, customerB.id)).toBeNull();
    expect(await getCustomerById(tenantB.id, customerA.id)).toBeNull();
  });

  it('tenants table itself is RLS-protected: tenant A cannot read tenant B', async () => {
    const tenantA = await createTestTenant('A');
    const tenantB = await createTestTenant('B');

    const visibleFromA = await withTenant(tenantA.id, async (client) =>
      client.query<{ id: string }>('SELECT id FROM tenants'),
    );
    const visibleFromB = await withTenant(tenantB.id, async (client) =>
      client.query<{ id: string }>('SELECT id FROM tenants'),
    );

    expect(visibleFromA.rows.map((r) => r.id)).toEqual([tenantA.id]);
    expect(visibleFromB.rows.map((r) => r.id)).toEqual([tenantB.id]);
  });
});

describe('row-level security: writes are isolated', () => {
  it('INSERT into customers under tenant A context only succeeds for tenant A', async () => {
    const tenantA = await createTestTenant('A');
    const tenantB = await createTestTenant('B');

    // Try to insert a customer for tenant B while context is tenant A.
    // RLS should prevent this — the policy has USING but no WITH CHECK
    // explicitly, so by default WITH CHECK = USING and the insert is
    // rejected because the inserted row would not pass the USING expression.
    await expect(
      withTenant(tenantA.id, async (client) =>
        client.query('INSERT INTO customers (tenant_id) VALUES ($1)', [tenantB.id]),
      ),
    ).rejects.toThrow();
  });
});

describe('row-level security: connection role is non-superuser', () => {
  it('the application role does not have BYPASSRLS', async () => {
    // Sanity check: a superuser would silently bypass RLS, defeating every
    // test above. Confirm we are connected as a normal role.
    const pool = getPool();
    const client = await pool.connect();
    try {
      const result = await client.query<{ rolbypassrls: boolean; rolsuper: boolean }>(
        'SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user',
      );
      expect(result.rows[0]?.rolbypassrls).toBe(false);
      expect(result.rows[0]?.rolsuper).toBe(false);
    } finally {
      client.release();
    }
  });
});
