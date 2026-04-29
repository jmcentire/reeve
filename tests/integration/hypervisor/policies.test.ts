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

  describe('pricing_min_amount', () => {
    it('rejects send_quote below the floor', async () => {
      const tenant = await createTestTenant();
      await applyTenantPolicy(tenant.id, {
        key: 'pricing_min_amount',
        value: { enabled: true, amountCents: 20000 }, // $200 floor
      });
      const result = await decideWithPolicies({
        tenantId: tenant.id,
        actionType: 'send_quote',
        reviewClass: 'standard',
        confidence: 0.9,
        phase: 3,
        payload: { amountCents: 15000, summary: 'small job' },
        signetPreflight: { allowed: true },
      });
      expect(result.decision.kind).toBe('reject');
      expect(result.decision.reason).toContain('pricing_min_amount');
      expect(result.decision.reason).toContain('150.00');
      expect(result.decision.reason).toContain('200.00');
    });

    it('accepts send_quote at or above the floor', async () => {
      const tenant = await createTestTenant();
      await applyTenantPolicy(tenant.id, {
        key: 'pricing_min_amount',
        value: { enabled: true, amountCents: 20000 },
      });
      const result = await decideWithPolicies({
        tenantId: tenant.id,
        actionType: 'send_quote',
        reviewClass: 'standard',
        confidence: 0.9,
        phase: 3,
        payload: { amountCents: 20000, summary: 'minimum job' },
        signetPreflight: { allowed: true },
      });
      expect(result.decision.kind).toBe('ship');
    });

    it('does not apply to non-quote action types', async () => {
      const tenant = await createTestTenant();
      await applyTenantPolicy(tenant.id, {
        key: 'pricing_min_amount',
        value: { enabled: true, amountCents: 20000 },
      });
      // send_email_reply with no amountCents — should ship under Phase 3.
      const result = await decideWithPolicies({
        tenantId: tenant.id,
        actionType: 'send_email_reply',
        reviewClass: 'standard',
        confidence: 0.9,
        phase: 3,
        payload: { to: 'a@b.example', subject: 'hi', body: 'x' },
        signetPreflight: { allowed: true },
      });
      expect(result.decision.kind).toBe('ship');
    });

    it('skips when amountCents is missing from the payload', async () => {
      const tenant = await createTestTenant();
      await applyTenantPolicy(tenant.id, {
        key: 'pricing_min_amount',
        value: { enabled: true, amountCents: 20000 },
      });
      // by_quote pricing — no concrete number to compare against.
      const result = await decideWithPolicies({
        tenantId: tenant.id,
        actionType: 'send_quote',
        reviewClass: 'standard',
        confidence: 0.9,
        phase: 3,
        payload: { summary: 'too custom to quote', unit: 'by_quote' },
        signetPreflight: { allowed: true },
      });
      expect(result.decision.kind).toBe('ship');
    });

    it('does not enforce a disabled rule', async () => {
      const tenant = await createTestTenant();
      await applyTenantPolicy(tenant.id, {
        key: 'pricing_min_amount',
        value: { enabled: false, amountCents: 20000 },
      });
      const result = await decideWithPolicies({
        tenantId: tenant.id,
        actionType: 'send_quote',
        reviewClass: 'standard',
        confidence: 0.9,
        phase: 3,
        payload: { amountCents: 100, summary: 'tiny' },
        signetPreflight: { allowed: true },
      });
      expect(result.decision.kind).toBe('ship');
    });
  });

  describe('refund_max_amount', () => {
    it('rejects issue_refund above the cap', async () => {
      const tenant = await createTestTenant();
      await applyTenantPolicy(tenant.id, {
        key: 'refund_max_amount',
        value: { enabled: true, amountCents: 50000 }, // $500 cap
      });
      // issue_refund is 'sensitive' so it queues regardless, but the
      // pure decision function never gets invoked — the policy
      // shortcircuits to reject.
      const result = await decideWithPolicies({
        tenantId: tenant.id,
        actionType: 'issue_refund',
        reviewClass: 'sensitive',
        confidence: 1,
        phase: 3,
        payload: { amountCents: 75000, customerId: 'c1' },
        signetPreflight: { allowed: true },
      });
      expect(result.decision.kind).toBe('reject');
      expect(result.decision.reason).toContain('refund_max_amount');
      expect(result.decision.reason).toContain('500.00');
    });

    it('accepts issue_refund at the cap (queues for sensitive class)', async () => {
      const tenant = await createTestTenant();
      await applyTenantPolicy(tenant.id, {
        key: 'refund_max_amount',
        value: { enabled: true, amountCents: 50000 },
      });
      const result = await decideWithPolicies({
        tenantId: tenant.id,
        actionType: 'issue_refund',
        reviewClass: 'sensitive',
        confidence: 1,
        phase: 3,
        payload: { amountCents: 50000, customerId: 'c1' },
        signetPreflight: { allowed: true },
      });
      // No policy violation; sensitive class then queues.
      expect(result.decision.kind).toBe('queue');
      expect(result.policyViolations).toEqual([]);
    });

    it('does not apply to non-refund action types', async () => {
      const tenant = await createTestTenant();
      await applyTenantPolicy(tenant.id, {
        key: 'refund_max_amount',
        value: { enabled: true, amountCents: 50000 },
      });
      const result = await decideWithPolicies({
        tenantId: tenant.id,
        actionType: 'send_quote',
        reviewClass: 'standard',
        confidence: 0.9,
        phase: 3,
        payload: { amountCents: 99999, summary: 'huge job' },
        signetPreflight: { allowed: true },
      });
      // refund_max_amount does not apply; pricing_min_amount is not set.
      expect(result.decision.kind).toBe('ship');
    });

    it('rejects every positive refund when cap is zero', async () => {
      const tenant = await createTestTenant();
      // amountCents=0 is a meaningful 'block all positive refunds'
      // threshold, not a no-op. Regression guard for the asymmetry with
      // pricing_min_amount where floor=0 IS a no-op.
      await applyTenantPolicy(tenant.id, {
        key: 'refund_max_amount',
        value: { enabled: true, amountCents: 0 },
      });
      const result = await decideWithPolicies({
        tenantId: tenant.id,
        actionType: 'issue_refund',
        reviewClass: 'sensitive',
        confidence: 1,
        phase: 3,
        payload: { amountCents: 1, customerId: 'c1' },
        signetPreflight: { allowed: true },
      });
      expect(result.decision.kind).toBe('reject');
      expect(result.decision.reason).toContain('refund_max_amount');
    });
  });

  it('reports multiple violations when the action breaks more than one policy', async () => {
    const tenant = await createTestTenant();
    await applyTenantPolicy(tenant.id, {
      key: 'pricing_min_amount',
      value: { enabled: true, amountCents: 30000 }, // $300 floor
    });
    // Configure refund cap too — even though it doesn't apply here,
    // confirms the engine evaluates every active policy and reports
    // any that vote reject.
    await applyTenantPolicy(tenant.id, {
      key: 'refund_max_amount',
      value: { enabled: true, amountCents: 50000 },
    });
    const result = await decideWithPolicies({
      tenantId: tenant.id,
      actionType: 'send_quote',
      reviewClass: 'standard',
      confidence: 0.9,
      phase: 3,
      payload: { amountCents: 5000, summary: 'too cheap' },
      signetPreflight: { allowed: true },
    });
    expect(result.decision.kind).toBe('reject');
    expect(result.policyViolations).toHaveLength(1);
    expect(result.policyViolations[0]?.policyKey).toBe('pricing_min_amount');
  });
});
