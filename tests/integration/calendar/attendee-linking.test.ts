// Calendar ingest's attendee linking. Each attendee email becomes a
// customer (find-or-create), and the customer is linked to the event.
// The organizer is excluded — that's the operator themselves.

import { afterAll, describe, expect, it } from 'vitest';
import type {
  CalendarEvent,
  CalendarFetcher,
  FetchCalendarArgs,
  FetchCalendarResult,
} from '../../../src/adapters/calendar/inbound-interface.js';
import { ingestCalendar } from '../../../src/jobs/calendar-ingest.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import {
  attachEmailToCustomer,
  findCustomerByEmail,
  findOrCreateCustomerByEmail,
} from '../../../src/persistence/customer-emails.js';
import { listCustomerIdsForEvent } from '../../../src/persistence/external-calendar-event-customers.js';
import { getExternalCalendarEventByExternalId } from '../../../src/persistence/external-calendar-events.js';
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

class StaticFetcher implements CalendarFetcher {
  readonly vendor = 'google';
  constructor(private readonly events: readonly CalendarEvent[]) {}
  async fetch(_args: FetchCalendarArgs): Promise<FetchCalendarResult> {
    return { events: this.events, nextCursor: '2026-04-28T18:00:00.000Z', hasMore: false };
  }
}

function buildEvent(
  overrides: Partial<CalendarEvent> & Pick<CalendarEvent, 'externalId'>,
): CalendarEvent {
  return {
    externalCalendarId: 'primary',
    summary: 'Visit',
    description: null,
    location: null,
    startsAt: new Date('2026-05-01T15:00:00Z'),
    endsAt: new Date('2026-05-01T16:00:00Z'),
    isAllDay: false,
    organizerEmail: 'op@example.com',
    attendeeEmails: [],
    status: 'confirmed',
    vendorUpdatedAt: new Date('2026-04-28T18:00:00Z'),
    raw: {},
    ...overrides,
  };
}

describe('ingestCalendar attendee linking', () => {
  it('creates a customer and links them when an attendee is unknown', async () => {
    const tenant = await createTestTenant();
    const fetcher = new StaticFetcher([
      buildEvent({
        externalId: 'evt-1',
        attendeeEmails: ['unknown@cust.example'],
      }),
    ]);

    const result = await ingestCalendar({ tenantId: tenant.id, fetcher });

    expect(result.inserted).toBe(1);
    expect(result.customersCreated).toBe(1);
    expect(result.customersLinked).toBe(1);

    const stored = mustBeDefined(
      await getExternalCalendarEventByExternalId(tenant.id, 'google', 'primary', 'evt-1'),
    );
    const linkedIds = await listCustomerIdsForEvent(tenant.id, stored.id);
    expect(linkedIds).toHaveLength(1);

    const customerEmail = mustBeDefined(
      await findCustomerByEmail(tenant.id, 'unknown@cust.example'),
    );
    expect(linkedIds[0]).toBe(customerEmail.customerId);
  });

  it('reuses an existing customer when their email is already on file', async () => {
    const tenant = await createTestTenant();
    // Pre-create the customer (e.g., from a prior email exchange).
    const existing = await findOrCreateCustomerByEmail(tenant.id, 'bob@cust.example');

    const fetcher = new StaticFetcher([
      buildEvent({
        externalId: 'evt-2',
        attendeeEmails: ['bob@cust.example'],
      }),
    ]);

    const result = await ingestCalendar({ tenantId: tenant.id, fetcher });

    expect(result.customersCreated).toBe(0); // no new customer
    expect(result.customersLinked).toBe(1);

    const stored = mustBeDefined(
      await getExternalCalendarEventByExternalId(tenant.id, 'google', 'primary', 'evt-2'),
    );
    const linkedIds = await listCustomerIdsForEvent(tenant.id, stored.id);
    expect(linkedIds).toEqual([existing.customerId]);
  });

  it('does not link the organizer (the operator) as a customer', async () => {
    const tenant = await createTestTenant();
    const fetcher = new StaticFetcher([
      buildEvent({
        externalId: 'evt-3',
        organizerEmail: 'op@example.com',
        attendeeEmails: ['op@example.com', 'bob@cust.example'],
      }),
    ]);

    const result = await ingestCalendar({ tenantId: tenant.id, fetcher });

    // Two attendees in the payload, but only one becomes a customer.
    expect(result.customersLinked).toBe(1);
    expect(result.customersCreated).toBe(1);

    const stored = mustBeDefined(
      await getExternalCalendarEventByExternalId(tenant.id, 'google', 'primary', 'evt-3'),
    );
    const linkedIds = await listCustomerIdsForEvent(tenant.id, stored.id);
    expect(linkedIds).toHaveLength(1);
    const op = await findCustomerByEmail(tenant.id, 'op@example.com');
    expect(op).toBeNull();
  });

  it('links multiple attendees to one event', async () => {
    const tenant = await createTestTenant();
    const fetcher = new StaticFetcher([
      buildEvent({
        externalId: 'evt-multi',
        attendeeEmails: ['alice@cust.example', 'carol@cust.example', 'op@example.com'],
        organizerEmail: 'op@example.com',
      }),
    ]);

    const result = await ingestCalendar({ tenantId: tenant.id, fetcher });
    expect(result.customersLinked).toBe(2);
    expect(result.customersCreated).toBe(2);

    const stored = mustBeDefined(
      await getExternalCalendarEventByExternalId(tenant.id, 'google', 'primary', 'evt-multi'),
    );
    const linkedIds = await listCustomerIdsForEvent(tenant.id, stored.id);
    expect(linkedIds).toHaveLength(2);
  });

  it('is idempotent: re-ingesting the same event does not duplicate links', async () => {
    const tenant = await createTestTenant();
    const event = buildEvent({
      externalId: 'evt-idem',
      attendeeEmails: ['repeat@cust.example'],
    });
    const fetcher = new StaticFetcher([event]);

    await ingestCalendar({ tenantId: tenant.id, fetcher });
    await ingestCalendar({ tenantId: tenant.id, fetcher });

    const stored = mustBeDefined(
      await getExternalCalendarEventByExternalId(tenant.id, 'google', 'primary', 'evt-idem'),
    );
    const linkedIds = await listCustomerIdsForEvent(tenant.id, stored.id);
    expect(linkedIds).toHaveLength(1);
  });

  it('ensures the new customer is also discoverable by their email afterward', async () => {
    // The find-or-create path attaches the email; subsequent inbound mail
    // from this attendee should resolve to the same customer (cross-channel
    // dedup invariant).
    const tenant = await createTestTenant();
    const fetcher = new StaticFetcher([
      buildEvent({
        externalId: 'evt-discover',
        attendeeEmails: ['carol@cust.example'],
      }),
    ]);
    await ingestCalendar({ tenantId: tenant.id, fetcher });

    const fromEmail = mustBeDefined(await findCustomerByEmail(tenant.id, 'carol@cust.example'));
    expect(fromEmail.email).toBe('carol@cust.example');

    // Second find-or-create for the same email returns the same id (idempotent).
    const second = await findOrCreateCustomerByEmail(tenant.id, 'carol@cust.example');
    expect(second.customerId).toBe(fromEmail.customerId);
    expect(second.created).toBe(false);

    // Belt-and-braces: explicitly attaching the email again is a no-op.
    await attachEmailToCustomer(tenant.id, fromEmail.customerId, 'carol@cust.example');
  });
});
