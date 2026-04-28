// Sprint 4 exit gate: same human reaches the operator by email and is
// also a calendar attendee — both items surface under one customer's
// timeline. No mocked DB; the full ingestion pipelines run end-to-end.

import { afterAll, describe, expect, it } from 'vitest';
import type {
  CalendarEvent,
  CalendarFetcher,
  FetchCalendarArgs,
  FetchCalendarResult,
} from '../../src/adapters/calendar/inbound-interface.js';
import type {
  FetchInboundArgs,
  FetchInboundResult,
  InboundEmailFetcher,
  InboundEmailMessage,
} from '../../src/adapters/email/inbound-interface.js';
import { ingestCalendar } from '../../src/jobs/calendar-ingest.js';
import { ingestEmail } from '../../src/jobs/email-ingest.js';
import { closeAuthPool } from '../../src/persistence/auth-pool.js';
import { getConversationTimeline } from '../../src/persistence/conversation-timeline.js';
import { findCustomerByEmail } from '../../src/persistence/customer-emails.js';
import { mustBeDefined } from '../_helpers/assertions.js';
import { closeAllPools, createTestTenant, registerTestHooks } from './_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

class StaticEmailFetcher implements InboundEmailFetcher {
  readonly vendor = 'google';
  constructor(private readonly batches: readonly InboundEmailMessage[][]) {}
  fetchCalls = 0;
  async fetch(_args: FetchInboundArgs): Promise<FetchInboundResult> {
    const batch = this.batches[Math.min(this.fetchCalls, this.batches.length - 1)] ?? [];
    this.fetchCalls += 1;
    return { messages: batch, nextCursor: String(Date.now()), hasMore: false };
  }
}

class StaticCalendarFetcher implements CalendarFetcher {
  readonly vendor = 'google';
  constructor(private readonly events: readonly CalendarEvent[]) {}
  async fetch(_args: FetchCalendarArgs): Promise<FetchCalendarResult> {
    return {
      events: this.events,
      nextCursor: '2026-04-23T12:00:00.000Z',
      hasMore: false,
    };
  }
}

describe('cross-channel dedup (Sprint 4 exit gate)', () => {
  it('same human emailed and calendared resolves to one customer with a unified timeline', async () => {
    const tenant = await createTestTenant();

    // 1. Bob emails the operator. Email ingest creates the customer.
    const inbound: InboundEmailMessage = {
      externalId: 'bob-email-1',
      externalThreadId: 'thr-bob',
      from: 'Bob Customer <bob@cust.example>',
      fromAddress: 'bob@cust.example',
      to: ['op@example.com'],
      subject: 'Need a plumber',
      bodyText: 'My sink is leaking.',
      bodyHtml: null,
      receivedAt: new Date('2026-04-21T10:00:00Z'),
      inReplyToExternalId: null,
      raw: {},
    };
    const emailFetcher = new StaticEmailFetcher([[inbound]]);
    const emailResult = await ingestEmail({ tenantId: tenant.id, fetcher: emailFetcher });
    expect(emailResult.inserted).toBe(1);
    expect(emailResult.customersCreated).toBe(1);

    const customer = mustBeDefined(await findCustomerByEmail(tenant.id, 'bob@cust.example'));

    // 2. The operator schedules a visit. Calendar polling sees the
    //    event with Bob as an attendee. Same email → same customer
    //    (no second customer row).
    const event: CalendarEvent = {
      externalId: 'evt-bob-visit',
      externalCalendarId: 'primary',
      summary: 'Plumbing visit — Bob',
      description: null,
      location: '123 Main St',
      startsAt: new Date('2026-04-23T15:00:00Z'),
      endsAt: new Date('2026-04-23T16:00:00Z'),
      isAllDay: false,
      organizerEmail: 'op@example.com',
      attendeeEmails: ['bob@cust.example', 'op@example.com'],
      status: 'confirmed',
      vendorUpdatedAt: new Date('2026-04-22T20:00:00Z'),
      raw: {},
    };
    const calendarFetcher = new StaticCalendarFetcher([event]);
    const calResult = await ingestCalendar({ tenantId: tenant.id, fetcher: calendarFetcher });
    expect(calResult.inserted).toBe(1);
    // Crucial: no NEW customer was created — Bob already existed.
    expect(calResult.customersCreated).toBe(0);
    expect(calResult.customersLinked).toBe(1);

    // 3. The customer-keyed timeline shows BOTH items in chronological order.
    const timeline = await getConversationTimeline(tenant.id, customer.customerId, {
      direction: 'asc',
    });
    expect(timeline).toHaveLength(2);
    expect(timeline[0]).toMatchObject({
      type: 'message',
      subject: 'Need a plumber',
    });
    expect(timeline[1]).toMatchObject({
      type: 'calendar_event',
      summary: 'Plumbing visit — Bob',
    });
  });

  it('reverse order: calendar event first, then email — still one customer', async () => {
    const tenant = await createTestTenant();

    // 1. Calendar event arrives first. Carol becomes a customer via attendee linking.
    const event: CalendarEvent = {
      externalId: 'carol-evt',
      externalCalendarId: 'primary',
      summary: 'Quote',
      description: null,
      location: null,
      startsAt: new Date('2026-04-22T15:00:00Z'),
      endsAt: new Date('2026-04-22T16:00:00Z'),
      isAllDay: false,
      organizerEmail: 'op@example.com',
      attendeeEmails: ['carol@cust.example'],
      status: 'confirmed',
      vendorUpdatedAt: new Date('2026-04-20T12:00:00Z'),
      raw: {},
    };
    await ingestCalendar({
      tenantId: tenant.id,
      fetcher: new StaticCalendarFetcher([event]),
    });
    const carolFirst = mustBeDefined(await findCustomerByEmail(tenant.id, 'carol@cust.example'));

    // 2. Carol emails the operator. The existing customer must be reused.
    const inbound: InboundEmailMessage = {
      externalId: 'carol-mail-1',
      externalThreadId: 'thr-carol',
      from: 'Carol <carol@cust.example>',
      fromAddress: 'carol@cust.example',
      to: ['op@example.com'],
      subject: 'Following up',
      bodyText: 'Got the quote, looks good.',
      bodyHtml: null,
      receivedAt: new Date('2026-04-21T10:00:00Z'),
      inReplyToExternalId: null,
      raw: {},
    };
    const emailResult = await ingestEmail({
      tenantId: tenant.id,
      fetcher: new StaticEmailFetcher([[inbound]]),
    });
    expect(emailResult.customersCreated).toBe(0);

    const carolSecond = mustBeDefined(await findCustomerByEmail(tenant.id, 'carol@cust.example'));
    expect(carolSecond.customerId).toBe(carolFirst.customerId);

    const timeline = await getConversationTimeline(tenant.id, carolFirst.customerId);
    // Newest first: email (2026-04-21) → calendar (2026-04-22)? No, calendar
    // event STARTS 2026-04-22, but the email RECEIVED 2026-04-21. Newest
    // first should put calendar event first.
    expect(timeline).toHaveLength(2);
    expect(timeline[0]?.type).toBe('calendar_event');
    expect(timeline[1]?.type).toBe('message');
  });
});
