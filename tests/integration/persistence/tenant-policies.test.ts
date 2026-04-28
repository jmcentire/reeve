// Tenant policies persistence: upsert on (tenant, key), RLS isolation,
// audit-trail roundtrip.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import {
  applyTenantPolicy,
  getTenantPolicy,
  listTenantPolicies,
} from '../../../src/persistence/tenant-policies.js';
import { mustBeDefined } from '../../_helpers/assertions.js';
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

describe('tenant_policies persistence', () => {
  it('inserts a new policy and lists it', async () => {
    const tenant = await createTestTenant();
    await applyTenantPolicy(tenant.id, {
      key: 'no_sundays',
      value: { enabled: true },
      notes: 'mary said so',
    });
    const policies = await listTenantPolicies(tenant.id);
    expect(policies).toHaveLength(1);
    expect(policies[0]).toMatchObject({
      key: 'no_sundays',
      value: { enabled: true },
      notes: 'mary said so',
    });
  });

  it('upserts on (tenant_id, key): re-applying replaces value and audit', async () => {
    const tenant = await createTestTenant();
    await applyTenantPolicy(tenant.id, {
      key: 'no_sundays',
      value: { enabled: true },
    });
    await applyTenantPolicy(tenant.id, {
      key: 'no_sundays',
      value: { enabled: false },
      notes: 'changed her mind',
    });
    const fetched = mustBeDefined(await getTenantPolicy(tenant.id, 'no_sundays'));
    expect(fetched.value).toEqual({ enabled: false });
    expect(fetched.notes).toBe('changed her mind');
  });

  it('returns null for unknown keys', async () => {
    const tenant = await createTestTenant();
    const fetched = await getTenantPolicy(tenant.id, 'made_up');
    expect(fetched).toBeNull();
  });

  it('isolates policies across tenants (RLS)', async () => {
    const tenantA = await createTestTenant('a');
    const tenantB = await createTestTenant('b');
    await applyTenantPolicy(tenantA.id, {
      key: 'no_sundays',
      value: { enabled: true },
    });
    const fromB = await listTenantPolicies(tenantB.id);
    expect(fromB).toEqual([]);
    const aSeesIt = await listTenantPolicies(tenantA.id);
    expect(aSeesIt).toHaveLength(1);
  });

  it('preserves arbitrary JSONB shapes for forward-compat keys', async () => {
    const tenant = await createTestTenant();
    await applyTenantPolicy(tenant.id, {
      key: 'business_hours',
      value: {
        timezone: 'America/Chicago',
        days: [
          { day: 'mon', open: '08:00', close: '17:00' },
          { day: 'tue', open: '08:00', close: '17:00' },
        ],
      },
    });
    const fetched = mustBeDefined(await getTenantPolicy(tenant.id, 'business_hours'));
    expect(fetched.value).toMatchObject({ timezone: 'America/Chicago' });
    expect((fetched.value as { days: unknown[] }).days).toHaveLength(2);
  });
});
