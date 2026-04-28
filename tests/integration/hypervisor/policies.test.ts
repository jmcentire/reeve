// Hypervisor policy-check tests. The pure decide() function is unit-
// tested already; this file pins down the I/O wrapper decideWithPolicies
// against real Postgres-backed tenant_policies rows.

import { afterAll, describe, expect, it } from 'vitest';
import { decideWithPolicies } from '../../../src/hypervisor/index.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { applyTenantPolicy } from '../../../src/persistence/tenant-policies.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

describe('decideWithPolicies', () => {
  it('delegates to decide() when no policies are active', async () => {
    const tenant = await createTestTenant();
    const result = await decideWithPolicies({
      tenantId: tenant.id,
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.8,
      phase: 1,
      payload: { to: 'a@b.example', subject: 'hi', body: 'x' },
      signetPreflight: { allowed: true },
    });
    // Phase 1 always queues — no policy interference.
    expect(result.decision.kind).toBe('queue');
    expect(result.policyViolations).toEqual([]);
  });

  it('rejects a Sunday booking when no_sundays is enabled', async () => {
    const tenant = await createTestTenant();
    await applyTenantPolicy(tenant.id, {
      key: 'no_sundays',
      value: { enabled: true },
    });
    // 2026-05-03 is a Sunday (UTC).
    const result = await decideWithPolicies({
      tenantId: tenant.id,
      actionType: 'book_appointment',
      reviewClass: 'standard',
      confidence: 0.95,
      phase: 3,
      payload: { startsAt: '2026-05-03T15:00:00Z', resourceId: 'r1' },
      signetPreflight: { allowed: true },
    });
    expect(result.decision.kind).toBe('reject');
    expect(result.decision.reason).toContain('no_sundays');
    expect(result.policyViolations).toHaveLength(1);
    expect(result.policyViolations[0]?.policyKey).toBe('no_sundays');
  });

  it('does not reject a Monday booking under the same policy', async () => {
    const tenant = await createTestTenant();
    await applyTenantPolicy(tenant.id, {
      key: 'no_sundays',
      value: { enabled: true },
    });
    const result = await decideWithPolicies({
      tenantId: tenant.id,
      actionType: 'book_appointment',
      reviewClass: 'standard',
      confidence: 0.95,
      phase: 3,
      payload: { startsAt: '2026-05-04T15:00:00Z', resourceId: 'r1' }, // Monday
      signetPreflight: { allowed: true },
    });
    expect(result.decision.kind).toBe('ship');
    expect(result.policyViolations).toEqual([]);
  });

  it('does not enforce a disabled policy', async () => {
    const tenant = await createTestTenant();
    await applyTenantPolicy(tenant.id, {
      key: 'no_sundays',
      value: { enabled: false },
    });
    const result = await decideWithPolicies({
      tenantId: tenant.id,
      actionType: 'book_appointment',
      reviewClass: 'standard',
      confidence: 0.95,
      phase: 3,
      payload: { startsAt: '2026-05-03T15:00:00Z', resourceId: 'r1' },
      signetPreflight: { allowed: true },
    });
    expect(result.decision.kind).toBe('ship');
  });

  it('does not apply no_sundays to non-booking action types', async () => {
    const tenant = await createTestTenant();
    await applyTenantPolicy(tenant.id, {
      key: 'no_sundays',
      value: { enabled: true },
    });
    // send_email_reply on a Sunday is fine.
    const result = await decideWithPolicies({
      tenantId: tenant.id,
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.8,
      phase: 3,
      payload: { to: 'a@b.example', subject: 'hi', body: 'x' },
      signetPreflight: { allowed: true },
    });
    expect(result.decision.kind).toBe('ship');
  });

  it('isolates policy enforcement across tenants', async () => {
    const tenantA = await createTestTenant('a');
    const tenantB = await createTestTenant('b');
    await applyTenantPolicy(tenantA.id, {
      key: 'no_sundays',
      value: { enabled: true },
    });
    // Tenant A is blocked on Sunday.
    const a = await decideWithPolicies({
      tenantId: tenantA.id,
      actionType: 'book_appointment',
      reviewClass: 'standard',
      confidence: 0.95,
      phase: 3,
      payload: { startsAt: '2026-05-03T15:00:00Z', resourceId: 'r1' },
      signetPreflight: { allowed: true },
    });
    expect(a.decision.kind).toBe('reject');

    // Tenant B has no policy → ships.
    const b = await decideWithPolicies({
      tenantId: tenantB.id,
      actionType: 'book_appointment',
      reviewClass: 'standard',
      confidence: 0.95,
      phase: 3,
      payload: { startsAt: '2026-05-03T15:00:00Z', resourceId: 'r1' },
      signetPreflight: { allowed: true },
    });
    expect(b.decision.kind).toBe('ship');
  });
});
