// Regression test for orphan-customer creation under a find-or-create race
// (DeepSec SEQ8).
//
// findOrCreateCustomerByPhone used to: (1) look up the phone, (2) on miss,
// createCustomer, (3) attachPhoneToCustomer. Two concurrent callers for the
// same phone both miss the lookup and both create a customer; the unique
// (tenant_id, phone_e164) key then lets exactly one attach win, leaving the
// loser's customer row orphaned (a customer that owns no phone).
//
// The fix keys off the attach's RETURNING customer_id: the loser detects it
// did not win, deletes its orphan, and returns the winner's customer. These
// tests fire many concurrent calls and assert no orphans survive.

import { afterAll, describe, expect, it } from 'vitest';
import type { CustomerId, TenantId } from '../../../src/domain/types.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import {
  findCustomerByPhone,
  findOrCreateCustomerByPhone,
} from '../../../src/persistence/customer-phones.js';
import { withTenant } from '../../../src/persistence/tenant-context.js';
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

async function countCustomers(tenantId: TenantId): Promise<number> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM customers',
    );
    return Number(result.rows[0]?.count ?? '0');
  });
}

async function countCustomersWithoutPhone(tenantId: TenantId): Promise<number> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
         FROM customers c
        WHERE NOT EXISTS (
          SELECT 1 FROM customer_phones p WHERE p.customer_id = c.id
        )`,
    );
    return Number(result.rows[0]?.count ?? '0');
  });
}

describe('findOrCreateCustomerByPhone race safety', () => {
  it('does not orphan a customer under concurrent creation for the same phone', async () => {
    const tenant = await createTestTenant();
    const phone = '+15555550142';

    const results = await Promise.all(
      Array.from({ length: 6 }, () => findOrCreateCustomerByPhone(tenant.id, phone, 'SMS Lead')),
    );

    // All callers resolve to the same canonical customer.
    const ids = new Set<CustomerId>(results.map((r) => r.customerId));
    expect(ids.size).toBe(1);

    // Exactly one caller reports having created the canonical customer.
    const creators = results.filter((r) => r.created);
    expect(creators).toHaveLength(1);
    const winnerId = creators[0]?.customerId;

    // No orphans: exactly one customer, and it owns the phone.
    expect(await countCustomers(tenant.id)).toBe(1);
    expect(await countCustomersWithoutPhone(tenant.id)).toBe(0);

    const attached = await findCustomerByPhone(tenant.id, phone);
    expect(attached?.customerId).toBe(winnerId);
  });

  it('remains a fast-path no-op once the phone is on file', async () => {
    const tenant = await createTestTenant();
    const phone = '+15555550143';
    const first = await findOrCreateCustomerByPhone(tenant.id, phone, 'First');
    expect(first.created).toBe(true);

    const results = await Promise.all(
      Array.from({ length: 4 }, () => findOrCreateCustomerByPhone(tenant.id, phone, 'Later')),
    );
    for (const r of results) {
      expect(r.created).toBe(false);
      expect(r.customerId).toBe(first.customerId);
      // Hints are ignored on the existing-customer path.
      expect(r.customer.displayName).toBe('First');
    }
    expect(await countCustomers(tenant.id)).toBe(1);
  });
});
