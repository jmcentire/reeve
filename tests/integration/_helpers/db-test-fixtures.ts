// Helpers for integration tests against a real Postgres. Each test that uses
// these helpers runs in isolation by creating its own ephemeral tenant and
// cleaning up after itself.
//
// Cleanup uses a privileged superuser connection with
// session_replication_role = replica so it can bypass triggers (notably the
// append-only triggers on the events table). This mirrors how production
// retention will eventually age events out: with a privileged job, not
// application code.

import pg from 'pg';
import { afterEach, beforeAll } from 'vitest';
import type { Tenant, TenantId } from '../../../src/domain/types.js';
import { tenantId as toTenantId } from '../../../src/domain/types.js';
import { closePool, getPool } from '../../../src/persistence/pool.js';
import { createTenant } from '../../../src/persistence/tenants.js';

const createdTenantIds: TenantId[] = [];

// Privileged cleanup pool. Uses jmcentire (Mac superuser) by default,
// override with TEST_CLEANUP_DATABASE_URL.
const cleanupConnString =
  process.env.TEST_CLEANUP_DATABASE_URL ??
  'postgres://jmcentire@localhost:5432/reeve_test?sslmode=disable';

let cleanupPool: pg.Pool | undefined;

function getCleanupPool(): pg.Pool {
  if (cleanupPool) return cleanupPool;
  cleanupPool = new pg.Pool({
    connectionString: cleanupConnString,
    max: 2,
    idleTimeoutMillis: 5_000,
  });
  return cleanupPool;
}

async function closeCleanupPool(): Promise<void> {
  if (cleanupPool) {
    await cleanupPool.end();
    cleanupPool = undefined;
  }
}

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
// Privileged path: bypasses both RLS (superuser has BYPASSRLS) and
// append-only triggers (session_replication_role = replica).
export async function cleanupTestTenants(): Promise<void> {
  if (createdTenantIds.length === 0) return;
  const ids = createdTenantIds.splice(0, createdTenantIds.length);
  const pool = getCleanupPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL session_replication_role = 'replica'");
    for (const id of ids) {
      // Cascading FKs handle the rest. operators uses ON DELETE RESTRICT,
      // so delete operators explicitly first.
      await client.query('DELETE FROM operators WHERE tenant_id = $1', [id]);
      await client.query('DELETE FROM tenants WHERE id = $1', [id]);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// Each test file using these helpers should call this at top level.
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

export async function closeAllPools(): Promise<void> {
  await closePool();
  await closeCleanupPool();
}

export { closePool, toTenantId };
