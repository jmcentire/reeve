// Integration tests for the notification publisher. Real Postgres
// + MemoryEmailSender so we can verify the email channel writes
// the right shape and the in_app channel drops a row.

import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MemoryEmailSender } from '../../../src/adapters/email/memory.js';
import { publishActionNeedsReview } from '../../../src/notifications/action-events.js';
import { createNotificationPublisher } from '../../../src/notifications/publisher.js';
import { createAction } from '../../../src/persistence/actions.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { setPreference } from '../../../src/persistence/operator-notification-prefs.js';
import { listInboxFor } from '../../../src/persistence/operator-notifications.js';
import { createOperator } from '../../../src/persistence/operators.js';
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

let emailSender: MemoryEmailSender;
beforeEach(() => {
  emailSender = new MemoryEmailSender();
});

const SENDER = 'Reeve <hello@reeve.tools>';
const BASE_URL = 'https://reeve.tools';

function makePublisher() {
  return createNotificationPublisher({ emailSender, senderAddress: SENDER });
}

describe('publishActionNeedsReview → publishToDeciders', () => {
  it('drops in_app rows and sends emails to every active decider', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-publish@example.com',
      displayName: 'Owner Owner',
      status: 'active',
    });
    const journey = await createOperator(tenant.id, {
      email: 'jay-publish@example.com',
      displayName: 'Jay Worker',
      status: 'active',
      role: 'journeyman',
    });
    const bookkeeper = await createOperator(tenant.id, {
      email: 'book-publish@example.com',
      displayName: 'Book Books',
      status: 'active',
      role: 'bookkeeper',
    });

    // Create a 'work'-category pending action; deciders should be
    // owner + journeyman (NOT bookkeeper, who only sees financial).
    const action = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'routine',
      confidence: 0.7,
      payload: { to: 'cust@example.com', subject: 's', body: 'b' },
    });

    await publishActionNeedsReview({
      publisher: makePublisher(),
      tenantId: tenant.id,
      action,
      baseUrl: BASE_URL,
    });

    // Owner inbox: in_app row exists.
    const ownerInbox = await listInboxFor(tenant.id, { operatorId: owner.id });
    expect(ownerInbox).toHaveLength(1);
    expect(ownerInbox[0]?.notificationType).toBe('action_needs_review');
    expect(ownerInbox[0]?.linkUrl).toContain(action.id);
    expect(ownerInbox[0]?.metadata.action_id).toBe(action.id);
    expect(ownerInbox[0]?.deliveredChannels).toEqual(['email']);

    // Journeyman inbox: in_app row exists.
    const jayInbox = await listInboxFor(tenant.id, { operatorId: journey.id });
    expect(jayInbox).toHaveLength(1);

    // Bookkeeper inbox: empty (work-category not in their decider scope).
    const bookInbox = await listInboxFor(tenant.id, { operatorId: bookkeeper.id });
    expect(bookInbox).toHaveLength(0);

    // Email channel: two sends (owner + journeyman). Bookkeeper not addressed.
    const emails = emailSender.sent;
    const recipients = emails.map((e) => e.to).sort();
    expect(recipients).toEqual([journey.email, owner.email].sort());
  });

  it('respects the operator-level preference override', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-override@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    // Owner opts out of the email channel for action_needs_review.
    await setPreference(tenant.id, owner.id, 'action_needs_review', 'email', false);

    const action = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'routine',
      confidence: 0.7,
      payload: { to: 'cust@example.com', subject: 's', body: 'b' },
    });
    await publishActionNeedsReview({
      publisher: makePublisher(),
      tenantId: tenant.id,
      action,
      baseUrl: BASE_URL,
    });

    // in_app row still exists.
    const inbox = await listInboxFor(tenant.id, { operatorId: owner.id });
    expect(inbox).toHaveLength(1);
    expect(inbox[0]?.deliveredChannels).toEqual([]);
    // Email NOT sent.
    expect(emailSender.sent).toHaveLength(0);
  });

  it('financial action targets owner + bookkeeper but not journeyman', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-fin@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const journey = await createOperator(tenant.id, {
      email: 'jay-fin@example.com',
      displayName: 'Jay',
      status: 'active',
      role: 'journeyman',
    });
    const bookkeeper = await createOperator(tenant.id, {
      email: 'book-fin@example.com',
      displayName: 'Book',
      status: 'active',
      role: 'bookkeeper',
    });
    const action = await createAction(tenant.id, {
      proposedBy: 'operator-facing',
      actionType: 'issue_refund',
      reviewClass: 'sensitive',
      confidence: 0.5,
      payload: { amount_usd: 50, customer_id: 'c-1' },
    });
    await publishActionNeedsReview({
      publisher: makePublisher(),
      tenantId: tenant.id,
      action,
      baseUrl: BASE_URL,
    });
    expect((await listInboxFor(tenant.id, { operatorId: owner.id })).length).toBe(1);
    expect((await listInboxFor(tenant.id, { operatorId: bookkeeper.id })).length).toBe(1);
    // Journeyman is in the WORK_ACTION_ROLES scope, not the financial decider scope.
    expect((await listInboxFor(tenant.id, { operatorId: journey.id })).length).toBe(0);
  });

  it('no-ops on a non-pending action (e.g., already shipped)', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-skip@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const action = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'routine',
      confidence: 0.99,
      payload: { to: 't@e.com', subject: 's', body: 'b' },
      disposition: 'approved',
    });
    await publishActionNeedsReview({
      publisher: makePublisher(),
      tenantId: tenant.id,
      action,
      baseUrl: BASE_URL,
    });
    expect((await listInboxFor(tenant.id, { operatorId: owner.id })).length).toBe(0);
    expect(emailSender.sent).toHaveLength(0);
  });

  it('skips archived (inactive) operators', async () => {
    const tenant = await createTestTenant();
    await createOperator(tenant.id, {
      email: 'owner-active@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const archived = await createOperator(tenant.id, {
      email: 'jay-archived@example.com',
      displayName: 'Jay',
      status: 'archived',
      role: 'journeyman',
    });
    const action = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'routine',
      confidence: 0.7,
      payload: { to: 't@e.com', subject: 's', body: 'b' },
    });
    await publishActionNeedsReview({
      publisher: makePublisher(),
      tenantId: tenant.id,
      action,
      baseUrl: BASE_URL,
    });
    expect((await listInboxFor(tenant.id, { operatorId: archived.id })).length).toBe(0);
  });
});

describe('cross-tenant isolation', () => {
  it('an operator in tenant A never sees notifications from tenant B', async () => {
    const a = await createTestTenant('iso-a');
    const b = await createTestTenant('iso-b');
    const opA = await createOperator(a.id, {
      email: 'op-a@example.com',
      displayName: 'A',
      status: 'active',
    });
    const opB = await createOperator(b.id, {
      email: 'op-b@example.com',
      displayName: 'B',
      status: 'active',
    });
    const actionA = await createAction(a.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'routine',
      confidence: 0.7,
      payload: { to: 't@e.com', subject: 's', body: 'b' },
    });
    await publishActionNeedsReview({
      publisher: makePublisher(),
      tenantId: a.id,
      action: actionA,
      baseUrl: BASE_URL,
    });
    // opA gets the row, opB sees nothing.
    expect((await listInboxFor(a.id, { operatorId: opA.id })).length).toBe(1);
    expect((await listInboxFor(b.id, { operatorId: opB.id })).length).toBe(0);
    // And the inbox in tenant B is empty even when we query under
    // tenant B's context for opA's id (RLS sieves it).
    expect((await listInboxFor(b.id, { operatorId: opA.id })).length).toBe(0);
  });
});
