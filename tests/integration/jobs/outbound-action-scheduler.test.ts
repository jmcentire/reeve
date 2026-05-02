// Outbound shipper integration tests for the four scheduler-shaped
// action types: book_appointment, reschedule_appointment,
// cancel_appointment, propose_supply_pickup_run. Real Postgres for
// the actions + bookings tables; a stub email sender in case the
// shipper picks up unrelated email actions during these runs.

import { afterAll, describe, expect, it } from 'vitest';
import type {
  TenantEmailSender,
  TenantOutboundEmail,
  TenantOutboundResult,
} from '../../../src/adapters/email/tenant-sender-interface.js';
import { shipOutboundActions } from '../../../src/jobs/outbound-action.js';
import {
  type Action,
  createAction,
  decideAction,
  getActionById,
} from '../../../src/persistence/actions.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import {
  type Booking,
  createBooking,
  getBookingById,
  listScheduledBookingsForResource,
} from '../../../src/persistence/bookings.js';
import { findOrCreateCustomerByEmail } from '../../../src/persistence/customer-emails.js';
import { createOperator } from '../../../src/persistence/operators.js';
import { createResource } from '../../../src/persistence/resources.js';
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

class StubSender implements TenantEmailSender {
  readonly vendor = 'google';
  sends: { tenantId: string; message: TenantOutboundEmail }[] = [];
  async send(args: {
    tenantId: string;
    message: TenantOutboundEmail;
  }): Promise<TenantOutboundResult> {
    this.sends.push({ tenantId: args.tenantId, message: args.message });
    return {
      externalId: 'gmail-msg-stub',
      externalThreadId: 'gmail-thr-stub',
    };
  }
}

async function approvedSchedulerAction(
  tenantId: ReturnType<typeof createTestTenant> extends Promise<{ id: infer I }> ? I : never,
  args: {
    actionType: string;
    payload: Record<string, unknown>;
    payloadFinal?: Record<string, unknown>;
  },
): Promise<Action> {
  // Use role: 'journeyman' so multiple approvals on the same tenant
  // don't trip operators_one_owner_per_tenant.
  const operator = await createOperator(tenantId as never, {
    email: `op-${Math.random().toString(36).slice(2, 8)}@example.com`,
    displayName: 'Op',
    role: 'journeyman',
  });
  const action = await createAction(tenantId as never, {
    proposedBy: 'scheduler',
    actionType: args.actionType,
    reviewClass: args.actionType === 'propose_supply_pickup_run' ? 'sensitive' : 'standard',
    confidence: 0.85,
    payload: args.payload,
  });
  await decideAction(tenantId as never, action.id, {
    disposition: args.payloadFinal ? 'edited' : 'approved',
    operatorId: operator.id,
    ...(args.payloadFinal ? { payloadFinal: args.payloadFinal } : {}),
  });
  return mustBeDefined(await getActionById(tenantId as never, action.id));
}

describe('shipOutboundActions — book_appointment', () => {
  it('inserts a new booking and marks the action shipped', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'book1@cust.example');
    const resource = await createResource(tenant.id, 'Truck 1', 'vehicle');
    const action = await approvedSchedulerAction(tenant.id, {
      actionType: 'book_appointment',
      payload: {
        customerId: customer.customerId,
        resourceId: resource.id,
        startsAt: '2026-05-04T15:00:00Z',
        endsAt: '2026-05-04T16:00:00Z',
        supplies: ['P-trap'],
        notes: 'Drain unclog',
      },
    });

    await shipOutboundActions({ emailSender: new StubSender() });

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.shippedAt).toBeInstanceOf(Date);
    expect(stored.externalSendId).toBeDefined();

    const bookings = await listScheduledBookingsForResource(
      tenant.id,
      resource.id,
      new Date('2026-05-04T00:00:00Z'),
      new Date('2026-05-05T00:00:00Z'),
    );
    expect(bookings).toHaveLength(1);
    const booking = bookings[0] as Booking;
    expect(booking.customerId).toBe(customer.customerId);
    expect(booking.supplies).toEqual(['P-trap']);
    expect(booking.notes).toBe('Drain unclog');
    expect(stored.externalSendId).toBe(booking.id);
  });

  it('rejects payload missing required fields and marks the action failed', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'book2@cust.example');
    const resource = await createResource(tenant.id, 'Truck 1', 'vehicle');
    const action = await approvedSchedulerAction(tenant.id, {
      actionType: 'book_appointment',
      payload: {
        customerId: customer.customerId,
        resourceId: resource.id,
        // missing startsAt / endsAt
      },
    });

    await shipOutboundActions({ emailSender: new StubSender() });

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('failed');
  });

  it('rejects when endsAt is not after startsAt', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'book3@cust.example');
    const resource = await createResource(tenant.id, 'Truck 1', 'vehicle');
    const action = await approvedSchedulerAction(tenant.id, {
      actionType: 'book_appointment',
      payload: {
        customerId: customer.customerId,
        resourceId: resource.id,
        startsAt: '2026-05-04T15:00:00Z',
        endsAt: '2026-05-04T15:00:00Z', // identical
      },
    });

    await shipOutboundActions({ emailSender: new StubSender() });

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('failed');
    expect(stored.rationale).toMatchObject({
      failure_reason: expect.stringMatching(/endsAt must be after startsAt/),
    });
  });

  it('honors payload_final over payload when the operator edited the proposal', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'book4@cust.example');
    const resource = await createResource(tenant.id, 'Truck 1', 'vehicle');
    const action = await approvedSchedulerAction(tenant.id, {
      actionType: 'book_appointment',
      payload: {
        customerId: customer.customerId,
        resourceId: resource.id,
        startsAt: '2026-05-04T15:00:00Z',
        endsAt: '2026-05-04T16:00:00Z',
      },
      payloadFinal: {
        customerId: customer.customerId,
        resourceId: resource.id,
        startsAt: '2026-05-04T17:00:00Z',
        endsAt: '2026-05-04T18:00:00Z',
        supplies: ['edited supply'],
      },
    });

    await shipOutboundActions({ emailSender: new StubSender() });

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('edited');
    const bookings = await listScheduledBookingsForResource(
      tenant.id,
      resource.id,
      new Date('2026-05-04T00:00:00Z'),
      new Date('2026-05-05T00:00:00Z'),
    );
    const booking = bookings[0] as Booking;
    expect(booking.scheduledFrom.toISOString()).toBe('2026-05-04T17:00:00.000Z');
    expect(booking.supplies).toEqual(['edited supply']);
  });

  it('respects the DB exclusion constraint when two bookings overlap on the same resource', async () => {
    const tenant = await createTestTenant();
    const customerA = await findOrCreateCustomerByEmail(tenant.id, 'overlap-a@cust.example');
    const customerB = await findOrCreateCustomerByEmail(tenant.id, 'overlap-b@cust.example');
    const resource = await createResource(tenant.id, 'Truck 1', 'vehicle');

    // First booking is committed before the action runs.
    await createBooking(tenant.id, {
      customerId: customerA.customerId,
      resourceId: resource.id,
      scheduledFrom: new Date('2026-05-04T15:00:00Z'),
      scheduledUntil: new Date('2026-05-04T16:00:00Z'),
    });

    // Second action proposes an overlapping booking.
    const action = await approvedSchedulerAction(tenant.id, {
      actionType: 'book_appointment',
      payload: {
        customerId: customerB.customerId,
        resourceId: resource.id,
        startsAt: '2026-05-04T15:30:00Z',
        endsAt: '2026-05-04T16:30:00Z',
      },
    });

    await shipOutboundActions({ emailSender: new StubSender() });

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    // The DB rejects with an exclusion-constraint violation; the
    // shipper marks the action failed.
    expect(stored.disposition).toBe('failed');
  });
});

describe('shipOutboundActions — reschedule_appointment', () => {
  it('moves the booking to the new window and marks shipped', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByEmail(tenant.id, 're1@cust.example');
    const resource = await createResource(tenant.id, 'Truck 1', 'vehicle');
    const existing = await createBooking(tenant.id, {
      customerId: customer.customerId,
      resourceId: resource.id,
      scheduledFrom: new Date('2026-05-04T15:00:00Z'),
      scheduledUntil: new Date('2026-05-04T16:00:00Z'),
    });
    const action = await approvedSchedulerAction(tenant.id, {
      actionType: 'reschedule_appointment',
      payload: {
        bookingId: existing.id,
        newStartsAt: '2026-05-04T17:00:00Z',
        newEndsAt: '2026-05-04T18:00:00Z',
        reason: 'customer asked',
      },
    });

    await shipOutboundActions({ emailSender: new StubSender() });

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.shippedAt).toBeInstanceOf(Date);

    const refreshed = mustBeDefined(await getBookingById(tenant.id, existing.id));
    expect(refreshed.scheduledFrom.toISOString()).toBe('2026-05-04T17:00:00.000Z');
    expect(refreshed.scheduledUntil.toISOString()).toBe('2026-05-04T18:00:00.000Z');
    expect(refreshed.notes).toMatch(/customer asked/);
  });

  it('fails when the booking does not exist', async () => {
    const tenant = await createTestTenant();
    const action = await approvedSchedulerAction(tenant.id, {
      actionType: 'reschedule_appointment',
      payload: {
        bookingId: '00000000-0000-0000-0000-000000000999',
        newStartsAt: '2026-05-04T17:00:00Z',
        newEndsAt: '2026-05-04T18:00:00Z',
        reason: 'doesnt-exist',
      },
    });

    await shipOutboundActions({ emailSender: new StubSender() });

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('failed');
  });
});

describe('shipOutboundActions — cancel_appointment', () => {
  it('marks the booking cancelled and frees its time slot', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'can1@cust.example');
    const resource = await createResource(tenant.id, 'Truck 1', 'vehicle');
    const existing = await createBooking(tenant.id, {
      customerId: customer.customerId,
      resourceId: resource.id,
      scheduledFrom: new Date('2026-05-04T15:00:00Z'),
      scheduledUntil: new Date('2026-05-04T16:00:00Z'),
    });
    const action = await approvedSchedulerAction(tenant.id, {
      actionType: 'cancel_appointment',
      payload: {
        bookingId: existing.id,
        reason: 'customer cancelled',
      },
    });

    await shipOutboundActions({ emailSender: new StubSender() });

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.shippedAt).toBeInstanceOf(Date);

    const refreshed = mustBeDefined(await getBookingById(tenant.id, existing.id));
    expect(refreshed.status).toBe('cancelled');

    // The slot is now free — listScheduledBookingsForResource excludes
    // cancelled rows.
    const stillScheduled = await listScheduledBookingsForResource(
      tenant.id,
      resource.id,
      new Date('2026-05-04T00:00:00Z'),
      new Date('2026-05-05T00:00:00Z'),
    );
    expect(stillScheduled).toHaveLength(0);
  });

  it('fails when the booking is already cancelled', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'can2@cust.example');
    const resource = await createResource(tenant.id, 'Truck 1', 'vehicle');
    const existing = await createBooking(tenant.id, {
      customerId: customer.customerId,
      resourceId: resource.id,
      scheduledFrom: new Date('2026-05-04T15:00:00Z'),
      scheduledUntil: new Date('2026-05-04T16:00:00Z'),
    });

    // First cancel succeeds.
    const first = await approvedSchedulerAction(tenant.id, {
      actionType: 'cancel_appointment',
      payload: { bookingId: existing.id, reason: 'first cancel' },
    });
    await shipOutboundActions({ emailSender: new StubSender() });
    expect(mustBeDefined(await getActionById(tenant.id, first.id)).shippedAt).toBeInstanceOf(Date);

    // Second cancel of the same booking fails.
    const second = await approvedSchedulerAction(tenant.id, {
      actionType: 'cancel_appointment',
      payload: { bookingId: existing.id, reason: 'redundant' },
    });
    await shipOutboundActions({ emailSender: new StubSender() });
    expect(mustBeDefined(await getActionById(tenant.id, second.id)).disposition).toBe('failed');
  });
});

describe('shipOutboundActions — propose_supply_pickup_run', () => {
  it('marks the action shipped without creating a booking row (advisory in v0.5)', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'pickup1@cust.example');
    const resource = await createResource(tenant.id, 'Truck 1', 'vehicle');
    const existing = await createBooking(tenant.id, {
      customerId: customer.customerId,
      resourceId: resource.id,
      scheduledFrom: new Date('2026-05-04T15:00:00Z'),
      scheduledUntil: new Date('2026-05-04T16:00:00Z'),
    });
    const action = await approvedSchedulerAction(tenant.id, {
      actionType: 'propose_supply_pickup_run',
      payload: {
        resourceId: resource.id,
        beforeBookingId: existing.id,
        pickupStartsAt: '2026-05-04T14:00:00Z',
        pickupEndsAt: '2026-05-04T14:30:00Z',
        supplier: 'Home Depot',
        items: ['P-trap', 'plumbers putty'],
        reasoning: 'items not on hand',
      },
    });

    await shipOutboundActions({ emailSender: new StubSender() });

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.shippedAt).toBeInstanceOf(Date);
    expect(stored.externalSendId).toBe(action.id);

    // No new booking row was created — pickup runs are advisory.
    const bookings = await listScheduledBookingsForResource(
      tenant.id,
      resource.id,
      new Date('2026-05-04T00:00:00Z'),
      new Date('2026-05-05T00:00:00Z'),
    );
    expect(bookings).toHaveLength(1); // just the original one
    expect(bookings[0]?.id).toBe(existing.id);
  });

  it('fails when items list is empty', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'pickup2@cust.example');
    const resource = await createResource(tenant.id, 'Truck 1', 'vehicle');
    const existing = await createBooking(tenant.id, {
      customerId: customer.customerId,
      resourceId: resource.id,
      scheduledFrom: new Date('2026-05-04T15:00:00Z'),
      scheduledUntil: new Date('2026-05-04T16:00:00Z'),
    });
    const action = await approvedSchedulerAction(tenant.id, {
      actionType: 'propose_supply_pickup_run',
      payload: {
        resourceId: resource.id,
        beforeBookingId: existing.id,
        pickupStartsAt: '2026-05-04T14:00:00Z',
        pickupEndsAt: '2026-05-04T14:30:00Z',
        supplier: 'Home Depot',
        items: [], // empty
      },
    });

    await shipOutboundActions({ emailSender: new StubSender() });

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('failed');
  });
});
