// GAP-F-003 durability (kindex 40a3718ecc1e): the booking-FSM-sync reconciler.
// shipBookAppointment proposes the HCP sync best-effort; a transient failure
// there leaves a booking with no sync action and no retry. This reconciler
// re-proposes the missing sync for HCP-connected tenants and alerts on stuck
// bookings. Real Postgres for bookings / actions / fsm_connections.

import { afterAll, describe, expect, it } from 'vitest';
import type { TenantId } from '../../../src/domain/types.js';
import { reconcileBookingFsmSync } from '../../../src/jobs/reconcile-booking-sync.js';
import { listPendingActions } from '../../../src/persistence/actions.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { createBooking } from '../../../src/persistence/bookings.js';
import { findOrCreateCustomerByEmail } from '../../../src/persistence/customer-emails.js';
import { upsertFsmConnection } from '../../../src/persistence/fsm.js';
import { createResource } from '../../../src/persistence/resources.js';
import { getSignet } from '../../../src/signet/stub.js';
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

async function connectHcp(tenantId: TenantId): Promise<void> {
  await upsertFsmConnection(tenantId, { fsmProvider: 'housecallpro', authMode: 'api_key' });
  await getSignet().put({
    tenantId,
    vendor: 'housecallpro',
    credentialKey: 'api_key',
    value: 'hcp-test-key',
  });
}

// A booking with NO sync action — i.e., the state after a swallowed
// proposeFsmSyncAction failure (createBooking persists the booking only).
async function bookingWithoutSync(tenantId: TenantId): Promise<string> {
  const customer = await findOrCreateCustomerByEmail(
    tenantId,
    `c-${Math.random().toString(36).slice(2, 8)}@cust.example`,
  );
  const resource = await createResource(tenantId, 'Truck 1', 'vehicle');
  const booking = await createBooking(tenantId, {
    customerId: customer.customerId,
    resourceId: resource.id,
    scheduledFrom: new Date('2026-07-04T15:00:00Z'),
    scheduledUntil: new Date('2026-07-04T16:00:00Z'),
  });
  return booking.id;
}

async function syncActionExists(tenantId: TenantId, bookingId: string): Promise<boolean> {
  const pending = await listPendingActions(tenantId);
  return pending.some(
    (a) =>
      a.actionType === 'sync_booking_to_fsm' &&
      (a.payload as { bookingId?: string }).bookingId === bookingId,
  );
}

describe('booking-FSM-sync reconciler (GAP-F-003 durability)', () => {
  it('re-proposes the sync for an HCP-connected tenant booking missing its sync action', async () => {
    const tenant = await createTestTenant();
    await connectHcp(tenant.id);
    const bookingId = await bookingWithoutSync(tenant.id);
    // Precondition: the swallowed-propose state — booking exists, no sync action.
    expect(await syncActionExists(tenant.id, bookingId)).toBe(false);

    const result = await reconcileBookingFsmSync();
    expect(result.reproposed).toBeGreaterThanOrEqual(1);
    expect(await syncActionExists(tenant.id, bookingId)).toBe(true);
  });

  it('does NOT flag a non-HCP tenant booking (no sync action is expected there)', async () => {
    const tenant = await createTestTenant(); // no FSM connection
    const bookingId = await bookingWithoutSync(tenant.id);

    await reconcileBookingFsmSync();
    // The non-HCP tenant is skipped; no sync action is created (and it would
    // NOT be counted stuck — that is the whole point of the HCP filter).
    expect(await syncActionExists(tenant.id, bookingId)).toBe(false);
  });

  it('counts a booking past the stuck threshold and still re-proposes it', async () => {
    const tenant = await createTestTenant();
    await connectHcp(tenant.id);
    const bookingId = await bookingWithoutSync(tenant.id);

    // Evaluate as if 2h have passed → the just-created booking is > the 1h
    // stuck threshold → alerted, and still re-proposed.
    const result = await reconcileBookingFsmSync({ now: Date.now() + 2 * 60 * 60 * 1000 });
    expect(result.stuck).toBeGreaterThanOrEqual(1);
    expect(result.reproposed).toBeGreaterThanOrEqual(1);
    expect(await syncActionExists(tenant.id, bookingId)).toBe(true);
  });

  it('re-proposes a missing sync even after the booking is older than 24h', async () => {
    const tenant = await createTestTenant();
    await connectHcp(tenant.id);
    const bookingId = await bookingWithoutSync(tenant.id);

    // A durable intent must not silently age out of a bounded retry window.
    const result = await reconcileBookingFsmSync({ now: Date.now() + 48 * 60 * 60 * 1000 });
    expect(result.stuck).toBeGreaterThanOrEqual(1);
    expect(result.reproposed).toBeGreaterThanOrEqual(1);
    expect(await syncActionExists(tenant.id, bookingId)).toBe(true);
  });
});
