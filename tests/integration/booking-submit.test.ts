// Integration tests for submitBookingRequest. Real Postgres;
// verifies customer linkage (with no-auto-attach defense),
// per-submission conversation, action insert + payload shape,
// audit-event emission, and RLS isolation.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../src/persistence/auth-pool.js';
import { listEvents } from '../../src/persistence/events.js';
import { findCustomerByEmail } from '../../src/persistence/customer-emails.js';
import { findCustomerByPhone } from '../../src/persistence/customer-phones.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
} from './_helpers/db-test-fixtures.js';
import { submitBookingRequest } from '../../src/web/public/booking-submit.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

const META = {
  ip: '127.0.0.1',
  userAgent: 'test-suite',
  referer: null,
};

describe('submitBookingRequest', () => {
  it('creates customer + conversation + message + action under tenant context', async () => {
    const tenant = await createTestTenant('book-base');
    const result = await submitBookingRequest({
      tenantId: tenant.id,
      slug: 'happy-shop',
      serviceName: 'Drain unclog',
      preferredWindowText: 'Tue PM',
      notes: 'slow drain',
      contactName: 'Jane',
      contactEmail: 'jane@example.invalid',
      contactPhoneE164: null,
      contactPhoneRaw: null,
      meta: META,
    });
    expect(result.action.actionType).toBe('request_appointment');
    expect(result.action.disposition).toBe('pending');
    expect(result.action.reviewClass).toBe('sensitive');
    expect(result.action.payload.source).toBe('public_booking_form');
    expect(result.customerWasCreated).toBe(true);
    expect((result.action.rationale as Record<string, unknown>).untrusted_input).toBe(true);
  });

  it('attaches phone to a NEWLY-created customer', async () => {
    const tenant = await createTestTenant('book-newphone');
    const result = await submitBookingRequest({
      tenantId: tenant.id,
      slug: 'shop',
      serviceName: null,
      preferredWindowText: '',
      notes: '',
      contactName: 'Phone Only',
      contactEmail: 'phone-only@example.invalid',
      contactPhoneE164: '+15035550100',
      contactPhoneRaw: '503-555-0100',
      meta: META,
    });
    expect(result.phoneAttached).toBe(true);
    expect(result.phoneUnverified).toBeNull();
    const linked = await findCustomerByPhone(tenant.id, '+15035550100');
    expect(linked?.customerId).toBe(result.customerId);
  });

  it('does NOT auto-attach phone to an existing customer (spoofing defense)', async () => {
    const tenant = await createTestTenant('book-spoof');
    // First booking — creates the customer + attaches the phone.
    await submitBookingRequest({
      tenantId: tenant.id,
      slug: 'shop',
      serviceName: null,
      preferredWindowText: '',
      notes: '',
      contactName: 'Jane Original',
      contactEmail: 'jane@example.invalid',
      contactPhoneE164: '+15035550101',
      contactPhoneRaw: '+15035550101',
      meta: META,
    });
    // Second booking — same email, different phone. The matching
    // customer has the original phone; the new submission's phone
    // must NOT auto-attach.
    const second = await submitBookingRequest({
      tenantId: tenant.id,
      slug: 'shop',
      serviceName: null,
      preferredWindowText: '',
      notes: '',
      contactName: 'Jane (or someone)',
      contactEmail: 'jane@example.invalid',
      contactPhoneE164: '+15035559999',
      contactPhoneRaw: '503-555-9999',
      meta: META,
    });
    expect(second.customerWasCreated).toBe(false);
    expect(second.phoneAttached).toBe(false);
    expect(second.phoneUnverified).not.toBeNull();
    // The new phone is NOT linked to the customer record.
    const stillOriginal = await findCustomerByPhone(tenant.id, '+15035550101');
    expect(stillOriginal?.customerId).toBe(second.customerId);
    const newAttempt = await findCustomerByPhone(tenant.id, '+15035559999');
    expect(newAttempt).toBeNull();
  });

  it('creates a fresh conversation per submission (per-submission scoping)', async () => {
    const tenant = await createTestTenant('book-perconv');
    const a = await submitBookingRequest({
      tenantId: tenant.id,
      slug: 'shop',
      serviceName: 'A',
      preferredWindowText: '',
      notes: '',
      contactName: 'Repeat',
      contactEmail: 'repeat@example.invalid',
      contactPhoneE164: null,
      contactPhoneRaw: null,
      meta: META,
    });
    const b = await submitBookingRequest({
      tenantId: tenant.id,
      slug: 'shop',
      serviceName: 'B',
      preferredWindowText: '',
      notes: '',
      contactName: 'Repeat',
      contactEmail: 'repeat@example.invalid',
      contactPhoneE164: null,
      contactPhoneRaw: null,
      meta: META,
    });
    // Same customer, different conversations (different actions).
    expect(a.customerId).toBe(b.customerId);
    expect(a.action.conversationId).not.toBe(b.action.conversationId);
  });

  it('emits an action_proposed event in the audit log', async () => {
    const tenant = await createTestTenant('book-audit');
    const result = await submitBookingRequest({
      tenantId: tenant.id,
      slug: 'shop',
      serviceName: null,
      preferredWindowText: '',
      notes: '',
      contactName: 'Audit',
      contactEmail: 'audit@example.invalid',
      contactPhoneE164: null,
      contactPhoneRaw: null,
      meta: META,
    });
    const events = await listEvents(tenant.id, { limit: 10 });
    const proposed = events.find(
      (e) =>
        e.eventType === 'action_proposed' &&
        (e.payload as Record<string, unknown>).action_id === result.action.id,
    );
    expect(proposed).toBeDefined();
  });

  it('links a found-by-email customer (no fresh customer created)', async () => {
    const tenant = await createTestTenant('book-link');
    const first = await submitBookingRequest({
      tenantId: tenant.id,
      slug: 'shop',
      serviceName: null,
      preferredWindowText: '',
      notes: '',
      contactName: 'First',
      contactEmail: 'link@example.invalid',
      contactPhoneE164: null,
      contactPhoneRaw: null,
      meta: META,
    });
    expect(first.customerWasCreated).toBe(true);
    const second = await submitBookingRequest({
      tenantId: tenant.id,
      slug: 'shop',
      serviceName: null,
      preferredWindowText: '',
      notes: '',
      contactName: 'Second time',
      contactEmail: 'link@example.invalid',
      contactPhoneE164: null,
      contactPhoneRaw: null,
      meta: META,
    });
    expect(second.customerWasCreated).toBe(false);
    expect(second.customerId).toBe(first.customerId);
  });

  it('cross-tenant isolation: tenant A bookings are invisible to tenant B', async () => {
    const a = await createTestTenant('iso-a');
    const b = await createTestTenant('iso-b');
    await submitBookingRequest({
      tenantId: a.id,
      slug: 'shop',
      serviceName: null,
      preferredWindowText: '',
      notes: '',
      contactName: 'Iso',
      contactEmail: 'iso@example.invalid',
      contactPhoneE164: null,
      contactPhoneRaw: null,
      meta: META,
    });
    const bSidewaysLookup = await findCustomerByEmail(b.id, 'iso@example.invalid');
    expect(bSidewaysLookup).toBeNull();
  });
});
