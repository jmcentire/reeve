// SEQ11 (cc0d60cac354) — the policy half of the non-numeric amountCents
// fail-open, real Postgres. pricingMinAmountRule / refundMaxAmountRule used
// readNumber (typeof number only), so a PRESENT-but-non-numeric payload
// amountCents (the JSON string "7000") read as ABSENT and slipped past the
// operator's floor / cap entirely. It must now be a VIOLATION (fail-closed).
//
// checkPolicies is exercised directly (no ship needed): it reads the tenant's
// applied policy and evaluates the rule against the given payload.

import { afterAll, describe, expect, it } from 'vitest';
import { checkPolicies } from '../../../src/hypervisor/policies.js';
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

function violationKeys(result: Awaited<ReturnType<typeof checkPolicies>>): readonly string[] {
  return result.kind === 'clean' ? result.violations.map((v) => v.policyKey) : [];
}

describe('pricing_min_amount — present-but-non-numeric quote amount', () => {
  it('a STRING amountCents "7000" trips the floor (fail-open closed)', async () => {
    const tenant = await createTestTenant();
    await applyTenantPolicy(tenant.id, {
      key: 'pricing_min_amount',
      value: { enabled: true, amountCents: 20000 }, // $200 floor
    });
    const result = await checkPolicies({
      tenantId: tenant.id,
      actionType: 'send_quote',
      payload: { amountCents: '7000' },
    });
    expect(result.kind).toBe('clean'); // known + enforceable, just a violation
    expect(violationKeys(result)).toContain('pricing_min_amount');
  });

  it('numeric happy-path is unchanged: above floor = no violation, below = violation', async () => {
    const tenant = await createTestTenant();
    await applyTenantPolicy(tenant.id, {
      key: 'pricing_min_amount',
      value: { enabled: true, amountCents: 20000 },
    });
    const above = await checkPolicies({
      tenantId: tenant.id,
      actionType: 'send_quote',
      payload: { amountCents: 30000 },
    });
    expect(violationKeys(above)).not.toContain('pricing_min_amount');

    const below = await checkPolicies({
      tenantId: tenant.id,
      actionType: 'send_quote',
      payload: { amountCents: 5000 },
    });
    expect(violationKeys(below)).toContain('pricing_min_amount');
  });

  it('a genuinely ABSENT amount does not trip the floor (under-block, status quo)', async () => {
    const tenant = await createTestTenant();
    await applyTenantPolicy(tenant.id, {
      key: 'pricing_min_amount',
      value: { enabled: true, amountCents: 20000 },
    });
    const result = await checkPolicies({
      tenantId: tenant.id,
      actionType: 'send_quote',
      payload: {},
    });
    expect(violationKeys(result)).not.toContain('pricing_min_amount');
  });
});

describe('refund_max_amount — present-but-non-numeric refund amount', () => {
  it('a STRING amountCents "7000" trips the cap (fail-open closed)', async () => {
    const tenant = await createTestTenant();
    await applyTenantPolicy(tenant.id, {
      key: 'refund_max_amount',
      value: { enabled: true, amountCents: 10000 }, // $100 cap
    });
    const result = await checkPolicies({
      tenantId: tenant.id,
      actionType: 'issue_refund',
      payload: { amountCents: '7000' },
    });
    expect(result.kind).toBe('clean');
    expect(violationKeys(result)).toContain('refund_max_amount');
  });

  it('numeric happy-path is unchanged: under cap = no violation, over = violation', async () => {
    const tenant = await createTestTenant();
    await applyTenantPolicy(tenant.id, {
      key: 'refund_max_amount',
      value: { enabled: true, amountCents: 10000 },
    });
    const under = await checkPolicies({
      tenantId: tenant.id,
      actionType: 'issue_refund',
      payload: { amountCents: 5000 },
    });
    expect(violationKeys(under)).not.toContain('refund_max_amount');

    const over = await checkPolicies({
      tenantId: tenant.id,
      actionType: 'issue_refund',
      payload: { amountCents: 20000 },
    });
    expect(violationKeys(over)).toContain('refund_max_amount');
  });
});
