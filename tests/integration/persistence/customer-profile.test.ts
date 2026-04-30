// Customer profile aggregator integration tests. Real Postgres; the
// projection composes existing read paths (customer + customer_emails
// + messages count + conversation timeline).

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { createConversation } from '../../../src/persistence/conversations.js';
import {
  attachEmailToCustomer,
  findOrCreateCustomerByEmail,
} from '../../../src/persistence/customer-emails.js';
import { getCustomerProfile } from '../../../src/persistence/customer-profile.js';
import { insertInboundEmail } from '../../../src/persistence/messages.js';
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

describe('getCustomerProfile', () => {
  it('returns null for an unknown customer id', async () => {
    const tenant = await createTestTenant();
    const profile = await getCustomerProfile(
      tenant.id,
      '00000000-0000-0000-0000-000000000000' as never,
    );
    expect(profile).toBeNull();
  });

  it('aggregates customer + emails + counts + recent timeline', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByEmail(
      tenant.id,
      'bob@cust.example',
      'Bob Customer',
    );
    // A second email to verify the profile lists both.
    await attachEmailToCustomer(tenant.id, customer.customerId, 'bob.alt@cust.example');

    const conv = await createConversation(tenant.id, {
      customerId: customer.customerId,
      externalThreadId: 'thr-bob-1',
      externalThreadVendor: 'google',
    });
    await insertInboundEmail(tenant.id, {
      conversationId: conv.id,
      customerId: customer.customerId,
      externalId: 'bob-1',
      externalVendor: 'google',
      subject: 'Need a plumber',
      bodyText: 'Sink is leaking.',
      bodyHtml: null,
      inReplyToExternalId: null,
      receivedAt: new Date('2026-04-21T10:00:00Z'),
    });
    await insertInboundEmail(tenant.id, {
      conversationId: conv.id,
      customerId: customer.customerId,
      externalId: 'bob-2',
      externalVendor: 'google',
      subject: 'Re: Need a plumber',
      bodyText: 'Tuesday at 2 works for me.',
      bodyHtml: null,
      inReplyToExternalId: null,
      receivedAt: new Date('2026-04-22T10:00:00Z'),
    });

    const profile = mustBeDefined(await getCustomerProfile(tenant.id, customer.customerId));
    expect(profile.customer.displayName).toBe('Bob Customer');
    expect(new Set(profile.emails)).toEqual(new Set(['bob@cust.example', 'bob.alt@cust.example']));
    expect(profile.messageCount).toBe(2);
    expect(profile.firstSeenAt?.toISOString()).toBe('2026-04-21T10:00:00.000Z');
    // Newest first.
    expect(profile.recentTimeline[0]).toMatchObject({
      type: 'message',
      subject: 'Re: Need a plumber',
    });
  });

  it('respects the timelineLimit option', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'lim@cust.example');
    const conv = await createConversation(tenant.id, {
      customerId: customer.customerId,
      externalThreadId: 'thr-lim',
      externalThreadVendor: 'google',
    });
    for (let i = 0; i < 5; i += 1) {
      await insertInboundEmail(tenant.id, {
        conversationId: conv.id,
        customerId: customer.customerId,
        externalId: `lim-${i}`,
        externalVendor: 'google',
        subject: `m-${i}`,
        bodyText: 'b',
        bodyHtml: null,
        inReplyToExternalId: null,
        receivedAt: new Date(`2026-04-${20 + i}T10:00:00Z`),
      });
    }
    const profile = mustBeDefined(
      await getCustomerProfile(tenant.id, customer.customerId, { timelineLimit: 2 }),
    );
    expect(profile.recentTimeline).toHaveLength(2);
    expect(profile.messageCount).toBe(5);
  });

  it('does not leak across tenants (RLS)', async () => {
    const tenantA = await createTestTenant('a');
    const tenantB = await createTestTenant('b');
    const ca = await findOrCreateCustomerByEmail(tenantA.id, 'a@cust.example');
    // Tenant B asking for tenant A's customer id sees null (RLS hides the row).
    const profile = await getCustomerProfile(tenantB.id, ca.customerId);
    expect(profile).toBeNull();
  });

  it('surfaces phone numbers and pending action count', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByEmail(
      tenant.id,
      'phone@cust.example',
      'Phone Customer',
    );
    // Attach a phone via the persistence helper (matches voice intake path).
    const { attachPhoneToCustomer } = await import('../../../src/persistence/customer-phones.js');
    await attachPhoneToCustomer(tenant.id, customer.customerId, '+15035550199');
    await attachPhoneToCustomer(tenant.id, customer.customerId, '+15035550200');

    // Two pending actions, one decided action — profile counts only pending.
    const { createAction, decideAction } = await import('../../../src/persistence/actions.js');
    const op = await (await import('../../../src/persistence/operators.js')).createOperator(
      tenant.id,
      { email: 'op@example.com', displayName: 'Op', status: 'active' },
    );
    await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.9,
      payload: { to: 'phone@cust.example' },
      customerId: customer.customerId,
    });
    await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_sms_reply',
      reviewClass: 'standard',
      confidence: 0.9,
      payload: { to: '+15035550199' },
      customerId: customer.customerId,
    });
    const decided = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.9,
      payload: { to: 'phone@cust.example' },
      customerId: customer.customerId,
    });
    await decideAction(tenant.id, decided.id, {
      disposition: 'rejected',
      operatorId: op.id,
    });

    const profile = mustBeDefined(await getCustomerProfile(tenant.id, customer.customerId));
    expect(new Set(profile.phones)).toEqual(new Set(['+15035550199', '+15035550200']));
    expect(profile.pendingActionCount).toBe(2);
  });
});
