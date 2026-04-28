// The booking-time-slot exclusion constraint is the database-level guarantee
// that no two SCHEDULED bookings for the same (tenant, resource) overlap.
// This is the structural backstop against double-booking; the agent and
// hypervisor logic SHOULD prevent it upstream, but the database REFUSES it
// regardless. Verified here under concurrent insertion attempts.

import { afterAll, describe, expect, it } from 'vitest';
import { createBooking } from '../../../src/persistence/bookings.js';
import { createCustomer } from '../../../src/persistence/customers.js';
import { closePool } from '../../../src/persistence/pool.js';
import { createResource } from '../../../src/persistence/resources.js';
import { createTestTenant, registerTestHooks } from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closePool();
});

describe('booking exclusion constraint', () => {
  it('rejects a second booking that overlaps the first for the same resource', async () => {
    const tenant = await createTestTenant();
    const customer = await createCustomer(tenant.id, { displayName: 'Customer' });
    const resource = await createResource(tenant.id, 'Resource A');

    const start = new Date('2026-04-30T14:00:00.000Z');
    const end = new Date('2026-04-30T15:00:00.000Z');

    await createBooking(tenant.id, {
      customerId: customer.id,
      resourceId: resource.id,
      scheduledFrom: start,
      scheduledUntil: end,
    });

    await expect(
      createBooking(tenant.id, {
        customerId: customer.id,
        resourceId: resource.id,
        scheduledFrom: start,
        scheduledUntil: end,
      }),
    ).rejects.toThrow();
  });

  it('rejects a second booking that partially overlaps the first', async () => {
    const tenant = await createTestTenant();
    const customer = await createCustomer(tenant.id);
    const resource = await createResource(tenant.id, 'Resource A');

    await createBooking(tenant.id, {
      customerId: customer.id,
      resourceId: resource.id,
      scheduledFrom: new Date('2026-05-01T14:00:00.000Z'),
      scheduledUntil: new Date('2026-05-01T15:00:00.000Z'),
    });

    await expect(
      createBooking(tenant.id, {
        customerId: customer.id,
        resourceId: resource.id,
        scheduledFrom: new Date('2026-05-01T14:30:00.000Z'),
        scheduledUntil: new Date('2026-05-01T15:30:00.000Z'),
      }),
    ).rejects.toThrow();
  });

  it('allows back-to-back bookings (touching but non-overlapping ranges)', async () => {
    const tenant = await createTestTenant();
    const customer = await createCustomer(tenant.id);
    const resource = await createResource(tenant.id, 'Resource A');

    // Range type uses '[)' inclusivity so [14:00, 15:00) and [15:00, 16:00) do NOT overlap.
    await expect(
      createBooking(tenant.id, {
        customerId: customer.id,
        resourceId: resource.id,
        scheduledFrom: new Date('2026-05-02T14:00:00.000Z'),
        scheduledUntil: new Date('2026-05-02T15:00:00.000Z'),
      }),
    ).resolves.toBeDefined();
    await expect(
      createBooking(tenant.id, {
        customerId: customer.id,
        resourceId: resource.id,
        scheduledFrom: new Date('2026-05-02T15:00:00.000Z'),
        scheduledUntil: new Date('2026-05-02T16:00:00.000Z'),
      }),
    ).resolves.toBeDefined();
  });

  it('allows the same time slot for different resources', async () => {
    const tenant = await createTestTenant();
    const customer = await createCustomer(tenant.id);
    const resourceA = await createResource(tenant.id, 'Resource A');
    const resourceB = await createResource(tenant.id, 'Resource B');

    const start = new Date('2026-05-03T14:00:00.000Z');
    const end = new Date('2026-05-03T15:00:00.000Z');

    await expect(
      createBooking(tenant.id, {
        customerId: customer.id,
        resourceId: resourceA.id,
        scheduledFrom: start,
        scheduledUntil: end,
      }),
    ).resolves.toBeDefined();
    await expect(
      createBooking(tenant.id, {
        customerId: customer.id,
        resourceId: resourceB.id,
        scheduledFrom: start,
        scheduledUntil: end,
      }),
    ).resolves.toBeDefined();
  });

  it('allows the same resource at the same time across different tenants', async () => {
    const tenantA = await createTestTenant('A');
    const tenantB = await createTestTenant('B');
    const customerA = await createCustomer(tenantA.id);
    const customerB = await createCustomer(tenantB.id);
    const resourceA = await createResource(tenantA.id, 'Resource A');
    const resourceB = await createResource(tenantB.id, 'Resource B');

    const start = new Date('2026-05-04T14:00:00.000Z');
    const end = new Date('2026-05-04T15:00:00.000Z');

    await expect(
      createBooking(tenantA.id, {
        customerId: customerA.id,
        resourceId: resourceA.id,
        scheduledFrom: start,
        scheduledUntil: end,
      }),
    ).resolves.toBeDefined();
    await expect(
      createBooking(tenantB.id, {
        customerId: customerB.id,
        resourceId: resourceB.id,
        scheduledFrom: start,
        scheduledUntil: end,
      }),
    ).resolves.toBeDefined();
  });

  it('under concurrent insertion of overlapping bookings, exactly one succeeds', async () => {
    const tenant = await createTestTenant();
    const customer = await createCustomer(tenant.id);
    const resource = await createResource(tenant.id, 'Resource A');

    const start = new Date('2026-05-05T14:00:00.000Z');
    const end = new Date('2026-05-05T15:00:00.000Z');

    // Fire two creations concurrently against the same slot. The exclusion
    // constraint is enforced by the database under concurrent transactions;
    // exactly one must succeed.
    const results = await Promise.allSettled([
      createBooking(tenant.id, {
        customerId: customer.id,
        resourceId: resource.id,
        scheduledFrom: start,
        scheduledUntil: end,
      }),
      createBooking(tenant.id, {
        customerId: customer.id,
        resourceId: resource.id,
        scheduledFrom: start,
        scheduledUntil: end,
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
  });
});
