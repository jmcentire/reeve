// Conversation timeline projection. Verifies the chronological merge of
// messages and calendar events for a customer, the cross-channel
// dedup invariant (one customer sees both their email and calendar
// items), and tenant isolation.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { getConversationTimeline } from '../../../src/persistence/conversation-timeline.js';
import { createConversation } from '../../../src/persistence/conversations.js';
import { findOrCreateCustomerByEmail } from '../../../src/persistence/customer-emails.js';
import { linkCustomerToCalendarEvent } from '../../../src/persistence/external-calendar-event-customers.js';
import { upsertExternalCalendarEvent } from '../../../src/persistence/external-calendar-events.js';
import { insertInboundEmail } from '../../../src/persistence/messages.js';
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

describe('getConversationTimeline', () => {
  it('returns messages for a customer in newest-first order by default', async () => {
    const tenant = await createTestTenant();
    const { customerId } = await findOrCreateCustomerByEmail(tenant.id, 'bob@cust.example');
    const conv = await createConversation(tenant.id, {
      customerId,
      externalThreadId: 'thr-1',
      externalThreadVendor: 'google',
    });
    await insertInboundEmail(tenant.id, {
      conversationId: conv.id,
      customerId,
      externalId: 'msg-1',
      externalVendor: 'google',
      subject: 'first email',
      bodyText: 'oldest message body',
      bodyHtml: null,
      inReplyToExternalId: null,
      receivedAt: new Date('2026-04-20T10:00:00Z'),
    });
    await insertInboundEmail(tenant.id, {
      conversationId: conv.id,
      customerId,
      externalId: 'msg-2',
      externalVendor: 'google',
      subject: 'second email',
      bodyText: 'newer message body',
      bodyHtml: null,
      inReplyToExternalId: null,
      receivedAt: new Date('2026-04-22T10:00:00Z'),
    });

    const items = await getConversationTimeline(tenant.id, customerId);
    expect(items).toHaveLength(2);
    expect(items[0]?.type).toBe('message');
    expect(items[0]).toMatchObject({ subject: 'second email' });
    expect(items[1]).toMatchObject({ subject: 'first email' });
  });

  it('merges calendar events into the timeline alongside messages', async () => {
    const tenant = await createTestTenant();
    const { customerId } = await findOrCreateCustomerByEmail(tenant.id, 'bob@cust.example');
    const conv = await createConversation(tenant.id, {
      customerId,
      externalThreadId: 'thr-2',
      externalThreadVendor: 'google',
    });

    // Message A: 2026-04-21
    await insertInboundEmail(tenant.id, {
      conversationId: conv.id,
      customerId,
      externalId: 'm-A',
      externalVendor: 'google',
      subject: 'inquiry',
      bodyText: null,
      bodyHtml: null,
      inReplyToExternalId: null,
      receivedAt: new Date('2026-04-21T15:00:00Z'),
    });

    // Calendar event B: starts 2026-04-23
    const upsert = await upsertExternalCalendarEvent(tenant.id, {
      externalVendor: 'google',
      externalCalendarId: 'primary',
      externalId: 'evt-B',
      summary: 'Site visit',
      description: null,
      location: '123 Main St',
      startsAt: new Date('2026-04-23T17:00:00Z'),
      endsAt: new Date('2026-04-23T18:00:00Z'),
      isAllDay: false,
      organizerEmail: 'op@example.com',
      attendeeEmails: ['bob@cust.example'],
      status: 'confirmed',
      vendorUpdatedAt: new Date('2026-04-22T20:00:00Z'),
      raw: {},
    });
    await linkCustomerToCalendarEvent(tenant.id, upsert.event.id, customerId);

    // Message C: 2026-04-25
    await insertInboundEmail(tenant.id, {
      conversationId: conv.id,
      customerId,
      externalId: 'm-C',
      externalVendor: 'google',
      subject: 'see you tomorrow',
      bodyText: null,
      bodyHtml: null,
      inReplyToExternalId: null,
      receivedAt: new Date('2026-04-25T09:00:00Z'),
    });

    const items = await getConversationTimeline(tenant.id, customerId);
    expect(items).toHaveLength(3);
    // Newest first: m-C → evt-B → m-A
    expect(items[0]).toMatchObject({ type: 'message', subject: 'see you tomorrow' });
    expect(items[1]).toMatchObject({ type: 'calendar_event', summary: 'Site visit' });
    expect(items[2]).toMatchObject({ type: 'message', subject: 'inquiry' });
  });

  it('respects the asc direction option', async () => {
    const tenant = await createTestTenant();
    const { customerId } = await findOrCreateCustomerByEmail(tenant.id, 'asc@cust.example');
    const conv = await createConversation(tenant.id, {
      customerId,
      externalThreadId: 'thr-asc',
      externalThreadVendor: 'google',
    });
    await insertInboundEmail(tenant.id, {
      conversationId: conv.id,
      customerId,
      externalId: 'asc-1',
      externalVendor: 'google',
      subject: 'first',
      bodyText: null,
      bodyHtml: null,
      inReplyToExternalId: null,
      receivedAt: new Date('2026-04-21T10:00:00Z'),
    });
    await insertInboundEmail(tenant.id, {
      conversationId: conv.id,
      customerId,
      externalId: 'asc-2',
      externalVendor: 'google',
      subject: 'second',
      bodyText: null,
      bodyHtml: null,
      inReplyToExternalId: null,
      receivedAt: new Date('2026-04-22T10:00:00Z'),
    });

    const asc = await getConversationTimeline(tenant.id, customerId, { direction: 'asc' });
    expect(asc[0]).toMatchObject({ subject: 'first' });
    expect(asc[1]).toMatchObject({ subject: 'second' });
  });

  it('limits results to the requested number, taking newest items', async () => {
    const tenant = await createTestTenant();
    const { customerId } = await findOrCreateCustomerByEmail(tenant.id, 'lim@cust.example');
    const conv = await createConversation(tenant.id, {
      customerId,
      externalThreadId: 'thr-lim',
      externalThreadVendor: 'google',
    });
    for (let i = 0; i < 5; i++) {
      await insertInboundEmail(tenant.id, {
        conversationId: conv.id,
        customerId,
        externalId: `lim-${i}`,
        externalVendor: 'google',
        subject: `m-${i}`,
        bodyText: null,
        bodyHtml: null,
        inReplyToExternalId: null,
        receivedAt: new Date(`2026-04-${20 + i}T10:00:00Z`),
      });
    }
    const items = await getConversationTimeline(tenant.id, customerId, { limit: 2 });
    expect(items).toHaveLength(2);
    // Newest two: m-4 (2026-04-24) and m-3 (2026-04-23)
    expect(items[0]).toMatchObject({ subject: 'm-4' });
    expect(items[1]).toMatchObject({ subject: 'm-3' });
  });

  it('returns only the customers own items (RLS within a tenant)', async () => {
    const tenant = await createTestTenant();
    const a = await findOrCreateCustomerByEmail(tenant.id, 'a@cust.example');
    const b = await findOrCreateCustomerByEmail(tenant.id, 'b@cust.example');
    const conv = await createConversation(tenant.id, {
      customerId: a.customerId,
      externalThreadId: 'thr-a',
      externalThreadVendor: 'google',
    });
    await insertInboundEmail(tenant.id, {
      conversationId: conv.id,
      customerId: a.customerId,
      externalId: 'a-msg',
      externalVendor: 'google',
      subject: 'a',
      bodyText: null,
      bodyHtml: null,
      inReplyToExternalId: null,
      receivedAt: new Date(),
    });
    const itemsForB = await getConversationTimeline(tenant.id, b.customerId);
    expect(itemsForB).toHaveLength(0);
  });

  it('truncates message body to a preview', async () => {
    const tenant = await createTestTenant();
    const { customerId } = await findOrCreateCustomerByEmail(tenant.id, 'long@cust.example');
    const conv = await createConversation(tenant.id, {
      customerId,
      externalThreadId: 'thr-long',
      externalThreadVendor: 'google',
    });
    const longBody = 'x'.repeat(500);
    await insertInboundEmail(tenant.id, {
      conversationId: conv.id,
      customerId,
      externalId: 'long-1',
      externalVendor: 'google',
      subject: 'long',
      bodyText: longBody,
      bodyHtml: null,
      inReplyToExternalId: null,
      receivedAt: new Date(),
    });
    const items = await getConversationTimeline(tenant.id, customerId);
    const first = items[0];
    if (!first || first.type !== 'message') throw new Error('expected message');
    expect(first.preview).toBeTruthy();
    expect((first.preview ?? '').length).toBeLessThanOrEqual(200);
  });
});
