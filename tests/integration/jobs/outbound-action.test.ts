// Outbound shipper integration tests. Real Postgres for the actions
// table; a stub TenantEmailSender so the cycle exercises end-to-end
// without hitting Gmail.
//
// Asserts on the specific actions we create in each test (set-based
// rather than count-based) so the suite is robust to leaked rows from
// any prior crashed run.

import { afterAll, describe, expect, it } from 'vitest';
import type {
  TenantEmailSender,
  TenantOutboundEmail,
  TenantOutboundResult,
} from '../../../src/adapters/email/tenant-sender-interface.js';
import { shipOutboundActions } from '../../../src/jobs/outbound-action.js';
import {
  type Action,
  type ActionId,
  createAction,
  decideAction,
  getActionById,
} from '../../../src/persistence/actions.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { createConversation } from '../../../src/persistence/conversations.js';
import { findOrCreateCustomerByEmail } from '../../../src/persistence/customer-emails.js';
import { createOperator } from '../../../src/persistence/operators.js';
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

interface CapturedSend {
  readonly tenantId: string;
  readonly message: TenantOutboundEmail;
}

class StubSender implements TenantEmailSender {
  readonly vendor = 'google';
  sends: CapturedSend[] = [];
  failOn: (m: TenantOutboundEmail) => boolean = () => false;
  private idCounter = 0;
  async send(args: {
    tenantId: string;
    message: TenantOutboundEmail;
  }): Promise<TenantOutboundResult> {
    if (this.failOn(args.message)) throw new Error('vendor: rate limited');
    this.sends.push({ tenantId: args.tenantId, message: args.message });
    this.idCounter += 1;
    return {
      externalId: `gmail-msg-${this.idCounter}`,
      externalThreadId: args.message.externalThreadId ?? `gmail-thr-${this.idCounter}`,
    };
  }
}

async function approvedAction(
  tenantId: ReturnType<typeof createTestTenant> extends Promise<{ id: infer I }> ? I : never,
  args: {
    payload: Record<string, unknown>;
    payloadFinal?: Record<string, unknown>;
    conversationId?: string;
  },
): Promise<Action> {
  const operator = await createOperator(tenantId as never, {
    email: `op-${Math.random().toString(36).slice(2, 6)}@example.com`,
    displayName: 'Op',
  });
  const action = await createAction(tenantId as never, {
    proposedBy: 'receptionist',
    actionType: 'send_email_reply',
    reviewClass: 'standard',
    confidence: 0.8,
    payload: args.payload,
    ...(args.conversationId ? { conversationId: args.conversationId as never } : {}),
  });
  await decideAction(tenantId as never, action.id, {
    disposition: args.payloadFinal ? 'edited' : 'approved',
    operatorId: operator.id,
    ...(args.payloadFinal ? { payloadFinal: args.payloadFinal } : {}),
  });
  return mustBeDefined(await getActionById(tenantId as never, action.id));
}

describe('shipOutboundActions', () => {
  it('ships an approved send_email_reply via the email sender and marks shipped_at', async () => {
    const tenant = await createTestTenant();
    const action = await approvedAction(tenant.id, {
      payload: {
        to: 'bob@cust.example',
        subject: 'Re: Need a plumber',
        body: 'Tuesday at 2 works.',
      },
    });

    const sender = new StubSender();
    await shipOutboundActions({ emailSender: sender });

    // The sender saw exactly one call for our action.
    const ours = sender.sends.filter((s) => s.tenantId === tenant.id);
    expect(ours).toHaveLength(1);
    expect(ours[0]?.message).toMatchObject({
      to: 'bob@cust.example',
      subject: 'Re: Need a plumber',
      bodyText: 'Tuesday at 2 works.',
    });

    // The action is marked shipped with a real external_send_id, but
    // disposition stays 'approved' (the operator's decision is invariant).
    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.shippedAt).toBeInstanceOf(Date);
    expect(stored.externalSendId).toMatch(/^gmail-msg-/);
    expect(stored.disposition).toBe('approved');
  });

  it('uses payload_final over payload when the operator edited the draft', async () => {
    const tenant = await createTestTenant();
    const action = await approvedAction(tenant.id, {
      payload: { to: 'a@b.example', subject: 'orig', body: 'orig body' },
      payloadFinal: { to: 'a@b.example', subject: 'edited', body: 'edited final body' },
    });
    expect(action.disposition).toBe('edited');

    const sender = new StubSender();
    await shipOutboundActions({ emailSender: sender });

    const sent = mustBeDefined(sender.sends.find((s) => s.tenantId === tenant.id));
    expect(sent.message.subject).toBe('edited');
    expect(sent.message.bodyText).toBe('edited final body');

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.shippedAt).toBeInstanceOf(Date);
    expect(stored.disposition).toBe('edited');
  });

  it('passes externalThreadId through when the conversation has a Gmail thread', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'thr@cust.example');
    const conv = await createConversation(tenant.id, {
      customerId: customer.customerId,
      externalThreadId: 'gmail-thread-XYZ',
      externalThreadVendor: 'google',
    });
    await approvedAction(tenant.id, {
      payload: { to: 'thr@cust.example', subject: 'Re: hi', body: 'reply body' },
      conversationId: conv.id,
    });

    const sender = new StubSender();
    await shipOutboundActions({ emailSender: sender });
    const sent = mustBeDefined(sender.sends.find((s) => s.tenantId === tenant.id));
    expect(sent.message.externalThreadId).toBe('gmail-thread-XYZ');
  });

  it('marks an action failed when the underlying send throws', async () => {
    const tenant = await createTestTenant();
    const action = await approvedAction(tenant.id, {
      payload: { to: 'x@y.example', subject: 'hi', body: 'body' },
    });
    const sender = new StubSender();
    sender.failOn = () => true;

    const result = await shipOutboundActions({ emailSender: sender });

    const ourErr = result.errors.find((e) => e.actionId === action.id);
    expect(ourErr?.error).toMatch(/rate limited/);

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('failed');
    expect(stored.shippedAt).toBeNull();
    expect(stored.rationale).toMatchObject({
      failure_reason: expect.stringContaining('rate limited'),
    });
  });

  it('does not re-ship an already-shipped action on a second cycle', async () => {
    const tenant = await createTestTenant();
    await approvedAction(tenant.id, {
      payload: { to: 'once@cust.example', subject: 'hi', body: 'body' },
    });
    const sender = new StubSender();
    await shipOutboundActions({ emailSender: sender });
    const firstCount = sender.sends.filter((s) => s.tenantId === tenant.id).length;
    expect(firstCount).toBe(1);

    await shipOutboundActions({ emailSender: sender });
    const secondCount = sender.sends.filter((s) => s.tenantId === tenant.id).length;
    expect(secondCount).toBe(1); // unchanged
  });

  it('does not pick up rejected or pending actions', async () => {
    const tenant = await createTestTenant();
    const operator = await createOperator(tenant.id, {
      email: 'rejop@example.com',
      displayName: 'Op',
    });

    // Rejected action.
    const rejected = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.7,
      payload: { to: 'rej@cust.example', subject: 'hi', body: 'body' },
    });
    await decideAction(tenant.id, rejected.id, {
      disposition: 'rejected',
      operatorId: operator.id,
    });

    // Pending action.
    const pending = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.7,
      payload: { to: 'pend@cust.example', subject: 'hi', body: 'body' },
    });

    const sender = new StubSender();
    await shipOutboundActions({ emailSender: sender });
    expect(sender.sends.filter((s) => s.tenantId === tenant.id)).toHaveLength(0);

    expect(mustBeDefined(await getActionById(tenant.id, rejected.id)).shippedAt).toBeNull();
    expect(mustBeDefined(await getActionById(tenant.id, pending.id)).shippedAt).toBeNull();
  });

  it('ships customer-facing email aliases through the email handler', async () => {
    const tenant = await createTestTenant();
    const operator = await createOperator(tenant.id, {
      email: 'aliases@example.com',
      displayName: 'Op',
    });
    const aliasTypes = [
      'send_appointment_confirmation',
      'send_faq_reply',
      'send_quote',
      'send_payment_reminder',
    ] as const;
    for (const actionType of aliasTypes) {
      const action = await createAction(tenant.id, {
        proposedBy: 'receptionist',
        actionType,
        reviewClass: 'standard',
        confidence: 0.9,
        payload: {
          to: `${actionType}@cust.example`,
          subject: `Subject for ${actionType}`,
          body: 'Body of the message.',
        },
      });
      await decideAction(tenant.id, action.id, {
        disposition: 'approved',
        operatorId: operator.id,
      });
    }
    const sender = new StubSender();
    const result = await shipOutboundActions({ emailSender: sender });
    expect(result.shipped).toBeGreaterThanOrEqual(aliasTypes.length);
    const sentForThisTenant = sender.sends.filter((s) => s.tenantId === tenant.id);
    expect(sentForThisTenant).toHaveLength(aliasTypes.length);
    for (const actionType of aliasTypes) {
      expect(sentForThisTenant.some((s) => s.message.subject === `Subject for ${actionType}`)).toBe(
        true,
      );
    }
  });

  it('skips action types it does not know how to ship (counted as unsupported)', async () => {
    const tenant = await createTestTenant();
    const operator = await createOperator(tenant.id, {
      email: 'unsupop@example.com',
      displayName: 'Op',
    });
    const action = await createAction(tenant.id, {
      proposedBy: 'scheduler',
      actionType: 'book_appointment', // no shipper handler yet
      reviewClass: 'standard',
      confidence: 0.7,
      payload: { resourceId: 'fake', startsAt: new Date().toISOString() },
    });
    await decideAction(tenant.id, action.id, {
      disposition: 'approved',
      operatorId: operator.id,
    });

    const sender = new StubSender();
    const result = await shipOutboundActions({ emailSender: sender });

    // Our action should have contributed at least one to skippedUnsupported.
    expect(result.skippedUnsupported).toBeGreaterThanOrEqual(1);

    // The action stays approved-but-unshipped — it'll re-appear next cycle.
    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.shippedAt).toBeNull();
    expect(stored.disposition).toBe('approved');
  });

  it('ships fail when payload is missing required fields', async () => {
    const tenant = await createTestTenant();
    const action = await approvedAction(tenant.id, {
      payload: { to: 'incomplete@cust.example' /* missing subject, body */ },
    });
    const sender = new StubSender();
    const result = await shipOutboundActions({ emailSender: sender });

    const ourErr = result.errors.find((e) => e.actionId === action.id);
    expect(ourErr).toBeDefined();
    expect(ourErr?.error).toMatch(/missing required fields/);
    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('failed');
  });

  it('blocks an approved action when a policy added later forbids it (ship-time gate)', async () => {
    // The operator approves a quote at $150. Then before the shipper
    // runs they add a $200 floor policy. The shipper must re-check
    // policies and refuse to ship — the policy is the operator's wish
    // at the moment of execution, not at the moment of approval.
    const tenant = await createTestTenant();
    const operator = await createOperator(tenant.id, {
      email: `gatedop-${Math.random().toString(36).slice(2, 6)}@example.com`,
      displayName: 'Op',
    });
    const action = await createAction(tenant.id, {
      proposedBy: 'pricing',
      actionType: 'send_quote',
      reviewClass: 'standard',
      confidence: 0.9,
      payload: { amountCents: 15000, summary: 'small repair' },
    });
    await decideAction(tenant.id, action.id, {
      disposition: 'approved',
      operatorId: operator.id,
    });

    // Policy added after approval, before ship.
    const { applyTenantPolicy } = await import('../../../src/persistence/tenant-policies.js');
    await applyTenantPolicy(tenant.id, {
      key: 'pricing_min_amount',
      value: { enabled: true, amountCents: 20000 },
    });

    const sender = new StubSender();
    const result = await shipOutboundActions({ emailSender: sender });

    const ourErr = result.errors.find((e) => e.actionId === action.id);
    expect(ourErr?.error).toContain('policy denied at ship time');
    expect(ourErr?.error).toContain('pricing_min_amount');

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('failed');
    expect(stored.shippedAt).toBeNull();
    expect(stored.rationale).toMatchObject({
      failure_reason: expect.stringContaining('pricing_min_amount'),
    });

    // Sanity: no email vendor call was made (the gate fires before
    // dispatch). send_quote has no email shipper handler, but the
    // assertion confirms the gate short-circuited rather than bubbling
    // through to "unsupported".
    expect(sender.sends.filter((s) => s.tenantId === tenant.id)).toHaveLength(0);
  });

  it('checks the effective payload (payload_final) against ship-time policies', async () => {
    // Operator originally approved at $150 with a $100 floor (compliant).
    // Then they edited the draft up to $250 — still compliant. Then
    // they tightened the floor to $300. Edit-then-tighten must be
    // caught by the gate using the edited (final) payload.
    const tenant = await createTestTenant();
    const action = await approvedAction(tenant.id, {
      payload: { amountCents: 15000, summary: 'starting price' },
      payloadFinal: { amountCents: 25000, summary: 'edited up' },
    });
    // Force the action_type to send_quote so the rule applies.
    // approvedAction defaults to send_email_reply; manually rewrite.
    const { getAuthPool } = await import('../../../src/persistence/auth-pool.js');
    await getAuthPool().query(`UPDATE actions SET action_type = 'send_quote' WHERE id = $1`, [
      action.id,
    ]);

    const { applyTenantPolicy } = await import('../../../src/persistence/tenant-policies.js');
    await applyTenantPolicy(tenant.id, {
      key: 'pricing_min_amount',
      value: { enabled: true, amountCents: 30000 },
    });

    const sender = new StubSender();
    const result = await shipOutboundActions({ emailSender: sender });

    const ourErr = result.errors.find((e) => e.actionId === action.id);
    expect(ourErr?.error).toContain('pricing_min_amount');
    // The reason should cite the edited amount (250.00), not the original 150.00.
    expect(ourErr?.error).toContain('250.00');
  });

  it('applies an approved set_tenant_policy action via the shipper', async () => {
    const tenant = await createTestTenant();
    const operator = await createOperator(tenant.id, {
      email: 'policyop@example.com',
      displayName: 'Op',
    });
    // Create + approve a set_tenant_policy action.
    const action = await createAction(tenant.id, {
      proposedBy: 'operator-facing',
      actionType: 'set_tenant_policy',
      reviewClass: 'sensitive',
      confidence: 1,
      payload: {
        key: 'no_sundays',
        value: { enabled: true },
        notes: 'requested via chat',
      },
    });
    await decideAction(tenant.id, action.id, {
      disposition: 'approved',
      operatorId: operator.id,
    });

    const sender = new StubSender();
    await shipOutboundActions({ emailSender: sender });

    // The policy is now active in the database.
    const { getTenantPolicy } = await import('../../../src/persistence/tenant-policies.js');
    const policy = mustBeDefined(await getTenantPolicy(tenant.id, 'no_sundays'));
    expect(policy.value).toEqual({ enabled: true });
    expect(policy.setByActionId).toBe(action.id);
    expect(policy.notes).toBe('requested via chat');

    // The action is marked shipped.
    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.shippedAt).toBeInstanceOf(Date);
    expect(stored.disposition).toBe('approved');
  });

  function expectActionId(id: ActionId): void {
    expect(typeof id).toBe('string');
  }
  void expectActionId;
});
