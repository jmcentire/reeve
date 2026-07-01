// SEQ7 ship-time backstop: shipEmailReply must refuse to send a reply whose
// recipient does not belong to the customer the action is for, even if a
// tampered/edited payload carries an arbitrary address. Real Postgres; a stub
// email sender proves the vendor is never called on a mismatch.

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
import { createConversation } from '../../../src/persistence/conversations.js';
import { findOrCreateCustomerByEmail } from '../../../src/persistence/customer-emails.js';
import { createOperator } from '../../../src/persistence/operators.js';
import type {
  SignetClient,
  SignetPreflight,
  VaultCredential,
} from '../../../src/signet/interface.js';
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
  sends: Array<{ tenantId: string; message: TenantOutboundEmail }> = [];
  private n = 0;
  async send(args: {
    tenantId: string;
    message: TenantOutboundEmail;
  }): Promise<TenantOutboundResult> {
    this.sends.push({ tenantId: args.tenantId, message: args.message });
    this.n += 1;
    return { externalId: `gmail-${this.n}`, externalThreadId: `thr-${this.n}` };
  }
}

const allowAll: SignetClient = {
  async preflight(): Promise<SignetPreflight> {
    return { allowed: true };
  },
  async put(): Promise<void> {},
  async get(): Promise<VaultCredential | null> {
    return null;
  },
  async delete(): Promise<void> {},
  async list(): Promise<readonly VaultCredential[]> {
    return [];
  },
};

async function approvedEmailAction(
  tenantId: Action['tenantId'],
  args: { to: string; conversationId: string },
): Promise<Action> {
  const operator = await createOperator(tenantId, {
    email: `op-${Math.random().toString(36).slice(2, 8)}@example.com`,
    displayName: 'Op',
  });
  const action = await createAction(tenantId, {
    proposedBy: 'receptionist',
    actionType: 'send_email_reply',
    reviewClass: 'standard',
    confidence: 0.9,
    payload: { to: args.to, subject: 'Re: hi', body: 'reply body' },
    conversationId: args.conversationId as never,
  });
  await decideAction(tenantId, action.id, { disposition: 'approved', operatorId: operator.id });
  return mustBeDefined(await getActionById(tenantId, action.id));
}

describe('shipEmailReply recipient check (SEQ7)', () => {
  it('refuses to ship when the recipient does not belong to the conversation customer', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'bob@cust.example');
    const conv = await createConversation(tenant.id, { customerId: customer.customerId });

    // Payload was tampered to redirect the reply to an attacker address.
    const action = await approvedEmailAction(tenant.id, {
      to: 'attacker@evil.com',
      conversationId: conv.id,
    });

    const sender = new StubSender();
    const result = await shipOutboundActions({ emailSender: sender, signet: allowAll });

    // The vendor was never called — no external side effect.
    expect(sender.sends.filter((s) => s.tenantId === tenant.id)).toHaveLength(0);

    // The action failed with the recipient-mismatch reason.
    const ourErr = result.errors.find((e) => e.actionId === action.id);
    expect(ourErr?.error).toContain('recipient does not match conversation customer');

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('failed');
    expect(stored.shippedAt).toBeNull();
  });

  it('ships normally when the recipient is on record for the conversation customer', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'alice@cust.example');
    const conv = await createConversation(tenant.id, { customerId: customer.customerId });

    const action = await approvedEmailAction(tenant.id, {
      to: 'alice@cust.example',
      conversationId: conv.id,
    });

    const sender = new StubSender();
    await shipOutboundActions({ emailSender: sender, signet: allowAll });

    const ours = sender.sends.filter((s) => s.tenantId === tenant.id);
    expect(ours).toHaveLength(1);
    expect(ours[0]?.message.to).toBe('alice@cust.example');

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.shippedAt).toBeInstanceOf(Date);
  });

  it('fails closed when the action has no customer linkage (unverifiable recipient)', async () => {
    // FIX 6: previously a no-linkage action allowed an unverified `to`. A
    // customer-facing reply with neither customerId nor a conversation-derived
    // customer must now be refused before any vendor call.
    const tenant = await createTestTenant();
    const operator = await createOperator(tenant.id, {
      email: `op-${Math.random().toString(36).slice(2, 8)}@example.com`,
      displayName: 'Op',
    });
    const action = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.9,
      // No conversationId, no customer on record → nothing to verify against.
      payload: { to: 'stranger@nowhere.example', subject: 'Re: hi', body: 'reply body' },
    });
    await decideAction(tenant.id, action.id, { disposition: 'approved', operatorId: operator.id });

    const sender = new StubSender();
    const result = await shipOutboundActions({ emailSender: sender, signet: allowAll });

    expect(sender.sends.filter((s) => s.tenantId === tenant.id)).toHaveLength(0);
    const ourErr = result.errors.find((e) => e.actionId === action.id);
    expect(ourErr?.error).toContain('recipient does not match conversation customer');
    expect(ourErr?.error).toContain('no customer linkage');

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('failed');
    expect(stored.shippedAt).toBeNull();
  });
});

describe('shipEmailReply cc exfiltration guard', () => {
  it('drops a cc recipient that does not belong to the action customer', async () => {
    // FIX 5: a tampered payload_final adds cc:[attacker] even though `to`
    // matches the customer. The reply still ships to the customer, but the
    // foreign cc is stripped so the drafted reply is not exfiltrated.
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'carol@cust.example');
    const conv = await createConversation(tenant.id, { customerId: customer.customerId });
    const operator = await createOperator(tenant.id, {
      email: `op-${Math.random().toString(36).slice(2, 8)}@example.com`,
      displayName: 'Op',
    });
    const action = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.9,
      payload: { to: 'carol@cust.example', subject: 'Re: hi', body: 'reply body' },
      conversationId: conv.id as never,
    });
    await decideAction(tenant.id, action.id, {
      disposition: 'edited',
      operatorId: operator.id,
      payloadFinal: {
        to: 'carol@cust.example',
        subject: 'Re: hi',
        body: 'reply body',
        cc: ['attacker@evil.com'],
      },
    });

    const sender = new StubSender();
    await shipOutboundActions({ emailSender: sender, signet: allowAll });

    const ours = sender.sends.filter((s) => s.tenantId === tenant.id);
    expect(ours).toHaveLength(1);
    // Reply still delivered to the customer...
    expect(ours[0]?.message.to).toBe('carol@cust.example');
    // ...but never to the attacker via cc.
    expect(ours[0]?.message.cc ?? []).not.toContain('attacker@evil.com');

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.shippedAt).toBeInstanceOf(Date);
  });
});
