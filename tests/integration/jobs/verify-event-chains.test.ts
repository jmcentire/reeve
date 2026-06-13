// GAP-F-011 — the chain-verify cron runner flags a tampered chain and
// emits an immutable tamper audit event. Real Postgres for the events
// table; tampering is forged on a privileged connection (post-GAP-F-005
// the application role can't UPDATE events).
//
// Scenarios:
//   1. An intact chain → not tampered, no tamper event emitted.
//   2. A payload mutated post-write → tampered, tamperedReason set, AND
//      an 'audit_chain_tamper_detected' event is appended to the tenant's
//      chain.
//   3. verifyAllTenantChains walks every active tenant and reports the
//      tampered count across them.

import { afterAll, describe, expect, it } from 'vitest';
import type { TenantId } from '../../../src/domain/types.js';
import { verifyAllTenantChains, verifyTenantChain } from '../../../src/jobs/verify-event-chains.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { appendEvent } from '../../../src/persistence/events.js';
import { withTenant } from '../../../src/persistence/tenant-context.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
  withPrivilegedClient,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

// Forge a post-write payload mutation on the privileged connection (the
// residual DBA-level tamper the chain verifier exists to catch).
async function tamperEventPayload(tenantId: TenantId, eventId: string): Promise<void> {
  await withPrivilegedClient(async (client) => {
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenantId]);
      await client.query('ALTER TABLE events DISABLE TRIGGER events_no_update');
      await client.query(`UPDATE events SET payload = '{"x": 999}'::jsonb WHERE id = $1`, [
        eventId,
      ]);
      await client.query('ALTER TABLE events ENABLE TRIGGER events_no_update');
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  });
}

async function countTamperEvents(tenantId: TenantId): Promise<number> {
  return withTenant(tenantId, async (client) => {
    const r = await client.query<{ c: string }>(
      "SELECT count(*)::text AS c FROM events WHERE event_type = 'audit_chain_tamper_detected'",
    );
    return Number(r.rows[0]?.c ?? 0);
  });
}

describe('GAP-F-011 — verifyTenantChain', () => {
  it('an intact chain reports not-tampered and emits no tamper event', async () => {
    const tenant = await createTestTenant();
    await appendEvent(tenant.id, { eventType: 'e1', actor: 'system', payload: { x: 1 } });
    await appendEvent(tenant.id, { eventType: 'e2', actor: 'system', payload: { x: 2 } });

    const report = await verifyTenantChain(tenant.id);

    expect(report.tampered).toBe(false);
    expect(report.tamperedReason).toBeNull();
    expect(await countTamperEvents(tenant.id)).toBe(0);
  });

  it('flags a tampered chain and emits an immutable tamper audit event', async () => {
    const tenant = await createTestTenant();
    await appendEvent(tenant.id, { eventType: 'e1', actor: 'system', payload: { x: 1 } });
    const target = await appendEvent(tenant.id, {
      eventType: 'e2',
      actor: 'system',
      payload: { x: 2 },
    });
    await appendEvent(tenant.id, { eventType: 'e3', actor: 'system', payload: { x: 3 } });

    await tamperEventPayload(tenant.id, target.id);

    const report = await verifyTenantChain(tenant.id);

    expect(report.tampered).toBe(true);
    expect(report.tamperedReason).toMatch(/recomputed this_hash .* does not match stored/);
    expect(report.tamperedAtEventId).toBe(target.id);

    // The tamper alarm is durable: an immutable audit event was appended.
    expect(await countTamperEvents(tenant.id)).toBe(1);
  });
});

describe('GAP-F-011 — verifyAllTenantChains (the cron body)', () => {
  it('walks active tenants and counts tampered chains', async () => {
    const clean = await createTestTenant();
    await appendEvent(clean.id, { eventType: 'e1', actor: 'system', payload: { x: 1 } });
    await appendEvent(clean.id, { eventType: 'e2', actor: 'system', payload: { x: 2 } });

    const dirty = await createTestTenant();
    await appendEvent(dirty.id, { eventType: 'e1', actor: 'system', payload: { x: 1 } });
    const target = await appendEvent(dirty.id, {
      eventType: 'e2',
      actor: 'system',
      payload: { x: 2 },
    });
    await tamperEventPayload(dirty.id, target.id);

    const result = await verifyAllTenantChains();

    // Other tenants may exist from earlier tests in the run; assert on the
    // two we created rather than absolute totals.
    expect(result.tenantsChecked).toBeGreaterThanOrEqual(2);
    expect(result.tamperedCount).toBeGreaterThanOrEqual(1);

    const cleanReport = result.reports.find((r) => r.tenantId === clean.id);
    const dirtyReport = result.reports.find((r) => r.tenantId === dirty.id);
    expect(cleanReport?.tampered).toBe(false);
    expect(dirtyReport?.tampered).toBe(true);
    expect(dirtyReport?.tamperedAtEventId).toBe(target.id);
    expect(await countTamperEvents(dirty.id)).toBe(1);
  });
});
