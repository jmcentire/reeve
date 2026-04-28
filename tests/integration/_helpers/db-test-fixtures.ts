// Helpers for integration tests against a real Postgres. Each test that uses
// these helpers runs in isolation by creating its own ephemeral tenant and
// cleaning up after itself.

import { afterEach, beforeAll } from 'vitest';
import type { Tenant, TenantId } from '../../../src/domain/types.js';
import { tenantId as toTenantId } from '../../../src/domain/types.js';
import { closePool, getPool } from '../../../src/persistence/pool.js';
import { withTenant } from '../../../src/persistence/tenant-context.js';
import { createTenant } from '../../../src/persistence/tenants.js';

const createdTenantIds: TenantId[] = [];

// Each test or describe block can call this to get a fresh tenant.
export async function createTestTenant(prefix = 'test'): Promise<Tenant> {
  const tenant = await createTenant({
    name: `${prefix}-${Math.random().toString(36).slice(2, 10)}`,
    status: 'active',
    timezone: 'America/Chicago',
  });
  createdTenantIds.push(tenant.id);
  return tenant;
}

// Drop all data created by createTestTenant. Runs after each test.
// Uses withTenant for each cleanup query so RLS context is set correctly
// inside an explicit transaction.
export async function cleanupTestTenants(): Promise<void> {
  if (createdTenantIds.length === 0) return;
  // Snapshot the list and clear it before iterating, so a partial failure
  // does not leave stale ids that re-ran cleanups would re-attempt.
  const ids = createdTenantIds.splice(0, createdTenantIds.length);
  for (const id of ids) {
    // operators has ON DELETE RESTRICT against tenants, so delete operators
    // first. customer_* tables and signet_vault_stub use ON DELETE CASCADE.
    await withTenant(id, async (client) => {
      await client.query('DELETE FROM operators WHERE tenant_id = $1', [id]);
    });
    await withTenant(id, async (client) => {
      await client.query('DELETE FROM tenants WHERE id = $1', [id]);
    });
  }
}

// Each test file using these helpers should call this in a top-level
// beforeAll/afterEach.
export function registerTestHooks(): void {
  beforeAll(async () => {
    // Trigger pool initialization eagerly so connection failures show up
    // in the setup, not in the first test.
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('SELECT 1');
    } finally {
      client.release();
    }
  });
  afterEach(async () => {
    await cleanupTestTenants();
  });
}

export { closePool, toTenantId };
