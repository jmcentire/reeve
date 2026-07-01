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
import { afterEach, beforeAll, beforeEach } from 'vitest';
import type { Tenant, TenantId } from '../../../src/domain/types.js';
import { tenantId as toTenantId } from '../../../src/domain/types.js';
import { installStackAdapters } from '../../../src/observability/stack-adapters.js';
import { createConversation } from '../../../src/persistence/conversations.js';
import { findOrCreateCustomerByEmail } from '../../../src/persistence/customer-emails.js';
import { closePool, getPool } from '../../../src/persistence/pool.js';
import { createTenant } from '../../../src/persistence/tenants.js';
import { getSignet } from '../../../src/signet/stub.js';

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

// Register a tenant created OUTSIDE createTestTenant (e.g. via the
// provisioning service's provisionTenant) so the afterEach cleanup wipes it
// along with the fixture tenants. Without this, a service-created tenant's
// rows + events would leak across test files (crowding cross-tenant cycles
// and breaking the chain verifier — see the truncate-all rationale below).
export function trackTenantForCleanup(id: TenantId): void {
  createdTenantIds.push(id);
}

// Each test or describe block can call this to get a fresh tenant.
export async function createTestTenant(prefix = 'test'): Promise<Tenant> {
  const tenant = await createTenant({
    name: `${prefix}-${Math.random().toString(36).slice(2, 10)}`,
    status: 'active',
    timezone: 'America/Chicago',
    // SaaS provisioning core: test tenants are active + fully wired so the
    // per-tenant effective_external_authority gate (status==active AND
    // provisioning_state==ready AND billing==active AND security==healthy)
    // does not block sends in the many tests that ship. createTenant defaults
    // a real new tenant to 'unprovisioned'; the fixture opts into 'ready'.
    provisioningState: 'ready',
    billingState: 'active',
    // Honest security_state: fixtures are fully wired, so opt into 'healthy'
    // (createTenant now defaults a fresh tenant to fail-closed 'keys_missing').
    securityState: 'healthy',
  });
  createdTenantIds.push(tenant.id);
  return tenant;
}

// Give a test tenant the baseline send capabilities (Gmail OAuth + a
// Telnyx sender number) so the Signet capability hard-gate (GAP-F-001)
// allows email/SMS sends. Tests that exercise the receptionist/draft
// loop or the outbound shipper for a connected business call this so
// proposals are not rejected at propose time and sends are not blocked
// at ship time. Tests that specifically assert the denial path do NOT
// call this (or inject a deny-all Signet client instead).
export async function provisionSendCapabilities(tenantId: TenantId): Promise<void> {
  const signet = getSignet();
  await signet.put({
    tenantId,
    vendor: 'google',
    credentialKey: 'oauth_access_token',
    value: 'ya29.test-token',
  });
  await signet.put({
    tenantId,
    vendor: 'telnyx',
    credentialKey: 'sender_number',
    value: '+15555550100',
  });
}

// Establish the customer linkage a customer-facing email reply requires: a
// customer on record for `email` plus a conversation tying the action to that
// customer. Returns the conversationId to set on the action. The outbound
// shipper's SEQ7 recipient check now FAILS CLOSED for an email action with no
// customer linkage, so email ship-success fixtures must call this and set the
// returned id as the action's conversationId.
export async function linkedConversationFor(tenantId: TenantId, email: string): Promise<string> {
  const customer = await findOrCreateCustomerByEmail(tenantId, email);
  const conv = await createConversation(tenantId, { customerId: customer.customerId });
  return conv.id;
}

// Tables with a `tenant_id` column we'll wipe between tests. Discovered
// via information_schema once at startup so a new business table doesn't
// silently leak rows across test files. Deliberately excludes
// `tenants` itself (cleared at the end after children are gone).
let cachedTenantChildTables: readonly string[] | undefined;

async function discoverTenantChildTables(): Promise<readonly string[]> {
  if (cachedTenantChildTables) return cachedTenantChildTables;
  const pool = getCleanupPool();
  const result = await pool.query<{ table_name: string }>(
    `SELECT c.table_name
       FROM information_schema.columns c
       JOIN information_schema.tables t
         ON t.table_schema = c.table_schema
        AND t.table_name = c.table_name
      WHERE c.column_name = 'tenant_id'
        AND c.table_schema = 'public'
        AND t.table_type = 'BASE TABLE'
        AND t.table_name <> 'tenants'
      ORDER BY c.table_name`,
  );
  cachedTenantChildTables = result.rows.map((r) => r.table_name);
  return cachedTenantChildTables;
}

// Drop all data created by createTestTenant. Runs after each test.
// Privileged path: bypasses RLS (superuser has BYPASSRLS) and append-
// only triggers (session_replication_role = replica). We can't rely on
// FK cascade here — replica mode disables those triggers too — so we
// delete from every business table that carries a tenant_id, then the
// tenant itself.
export async function cleanupTestTenants(): Promise<void> {
  if (createdTenantIds.length === 0) return;
  const ids = createdTenantIds.splice(0, createdTenantIds.length);
  const childTables = await discoverTenantChildTables();
  const pool = getCleanupPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL session_replication_role = 'replica'");
    for (const table of childTables) {
      await client.query(
        `DELETE FROM ${client.escapeIdentifier(table)} WHERE tenant_id = ANY($1)`,
        [ids],
      );
    }
    await client.query('DELETE FROM tenants WHERE id = ANY($1)', [ids]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// Module-level guard: truncate-all only runs once per Node process,
// even when registerTestHooks is invoked from many test files.
let globalTruncateRan = false;

// Wipe every tenant-scoped table + the tenants table at the start of
// the test process. Without this, tenants and rows from prior aborted
// test runs (Ctrl+C during a test, killed processes, OOM) accumulate
// in the test database. Cross-tenant cycle handlers like
// draftPendingMessages and shipOutboundActions read with LIMIT 50;
// 50 leftover rows from old runs can crowd out the new tenant's
// inserts, producing flakes that look like "expected length 1 got 0"
// (the cycle drafted, but for OTHER tenants' messages — kindex watch
// eaca0ccb5397). Same root cause for the chain-verifier flake: leaked
// events break chain integrity for verifiers that don't filter by
// tenant beyond RLS.
async function truncateAllOncePerProcess(): Promise<void> {
  if (globalTruncateRan) return;
  globalTruncateRan = true;
  const childTables = await discoverTenantChildTables();
  const pool = getCleanupPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL session_replication_role = 'replica'");
    for (const table of childTables) {
      await client.query(
        `TRUNCATE TABLE ${client.escapeIdentifier(table)} RESTART IDENTITY CASCADE`,
      );
    }
    await client.query('TRUNCATE TABLE tenants RESTART IDENTITY CASCADE');
    // Platform-wide tables carry NO tenant_id, so discoverTenantChildTables
    // (keyed on a tenant_id column) never finds them and a leaked row survives
    // across runs. stripe_webhook_events is the Stripe-event dedup ledger keyed
    // on the Stripe event id; a leftover evt_* row from a prior run makes every
    // fresh drain in the next run look like a duplicate (applied=0) — exactly
    // the cross-run flake the truncate-all guard exists to prevent.
    await client.query('TRUNCATE TABLE stripe_webhook_events RESTART IDENTITY CASCADE');
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// GAP-F-008: reset the global system_mode singleton to a fresh 'safe'
// row before each test. system_mode is a single global row (NOT
// tenant-scoped, so cleanupTestTenants doesn't touch it). Now that the
// degraded-mode state machine is load-bearing in the ship + decision
// paths and the readonly middleware, a test that deliberately drives the
// singleton into emergency-readonly / manual-only / stale would poison
// every subsequent test that ships or decides. Resetting it here (via the
// privileged cleanup pool) gives each test a healthy default; tests that
// want a specific mode set it in their own beforeEach/body, which runs
// after this one. Backdates nothing — derived_at = now() so it's fresh.
async function resetSystemModeSingleton(): Promise<void> {
  const pool = getCleanupPool();
  await pool.query(
    `INSERT INTO system_mode (id, mode, stack_state, derived_at, derived_by)
       VALUES ('current', 'safe', '{}'::jsonb, now(), 'test-hook-reset')
     ON CONFLICT (id) DO UPDATE
       SET mode = 'safe',
           stack_state = '{}'::jsonb,
           derived_at = now(),
           derived_by = 'test-hook-reset'`,
  );
}

// Each test file using these helpers should call this at top level.
export function registerTestHooks(): void {
  beforeAll(async () => {
    // Wire @stack/aegis + @stack/covenant adapters into Reeve so
    // validate() and withResourceBudget() behave the same as in
    // production. Idempotent — safe to call from every test file.
    installStackAdapters();
    // First file in the run wipes the database clean. Subsequent
    // files no-op because the truncate flag is set process-wide.
    await truncateAllOncePerProcess();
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
  beforeEach(async () => {
    await resetSystemModeSingleton();
  });
  afterEach(async () => {
    await cleanupTestTenants();
  });
}

// Run a callback on a privileged (superuser) connection. Models an actor
// that is NOT the NOBYPASSRLS application role: the table owner / a DBA. Used
// by tamper-detection tests that must forge events the application role can
// no longer write — post-GAP-F-005 the app role has UPDATE/DELETE on events
// REVOKEd, so "disable the trigger and UPDATE" is no longer possible as
// `reeve`; only a privileged role could attempt it, which is exactly the
// threat the chain verifier defends against.
export async function withPrivilegedClient<T>(
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const pool = getCleanupPool();
  const client = await pool.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

export async function closeAllPools(): Promise<void> {
  await closePool();
  await closeCleanupPool();
}

export { closePool, toTenantId };
