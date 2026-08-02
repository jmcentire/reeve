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
import {
  AUTHORITY_RECEIPT_EVENT,
  UNSUPPORTED_ACTION_TYPE_EVENT,
} from '../../../src/domain/security-events.js';
import { shipOutboundActions } from '../../../src/jobs/outbound-action.js';
import {
  type Action,
  type ActionId,
  createAction,
  createAutoShippedAction,
  decideAction,
  getActionById,
} from '../../../src/persistence/actions.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { authorityPayloadHash } from '../../../src/persistence/authority-receipts.js';
import { createConversation } from '../../../src/persistence/conversations.js';
import { findOrCreateCustomerByEmail } from '../../../src/persistence/customer-emails.js';
import { listEvents } from '../../../src/persistence/events.js';
import { createOperator } from '../../../src/persistence/operators.js';
import { withTenant } from '../../../src/persistence/tenant-context.js';
import type {
  PreflightArgs,
  PutCredentialArgs,
  SignetClient,
  SignetPreflight,
  VaultCredential,
} from '../../../src/signet/interface.js';
import { getSignet } from '../../../src/signet/stub.js';
import { mustBeDefined } from '../../_helpers/assertions.js';
import {
  closeAllPools,
  createTestTenant,
  linkedConversationFor,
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

// Signet client whose preflight always denies. Used to prove the
// ship-time capability gate fires BEFORE the vendor adapter is touched.
// The vault methods are unused by the gated path; they no-op / return
// empty so the object satisfies SignetClient.
class DenyAllSignet implements SignetClient {
  preflightCalls: PreflightArgs[] = [];
  async preflight(args: PreflightArgs): Promise<SignetPreflight> {
    this.preflightCalls.push(args);
    return { allowed: false, reason: 'missing capability: google/oauth_access_token' };
  }
  async put(_args: PutCredentialArgs): Promise<void> {}
  async get(): Promise<VaultCredential | null> {
    return null;
  }
  async delete(): Promise<void> {}
  async list(): Promise<readonly VaultCredential[]> {
    return [];
  }
}

// Give the tenant the Google OAuth capability the email send path
// requires, so the ship-time Signet hard-gate (GAP-F-001) allows the
// action and the test exercises the path it actually intends (policy
// gate, payload handling, vendor dispatch). The dedicated gate tests
// above cover the denied path.
async function provisionEmailCapability(tenantId: never): Promise<void> {
  await getSignet().put({
    tenantId: tenantId as never,
    vendor: 'google',
    credentialKey: 'oauth_access_token',
    value: 'ya29.test-token',
  });
}

async function approvedAction(
  tenantId: ReturnType<typeof createTestTenant> extends Promise<{ id: infer I }> ? I : never,
  args: {
    payload: Record<string, unknown>;
    payloadFinal?: Record<string, unknown>;
    conversationId?: string;
  },
): Promise<Action> {
  await provisionEmailCapability(tenantId as never);
  const operator = await createOperator(tenantId as never, {
    email: `op-${Math.random().toString(36).slice(2, 6)}@example.com`,
    displayName: 'Op',
  });
  // SEQ7 fail-closed: an email reply must be linked to the customer whose
  // address it targets. Establish that linkage from the effective recipient
  // unless the caller supplied its own conversationId.
  let conversationId = args.conversationId;
  if (!conversationId) {
    const effectiveTo = (args.payloadFinal?.to ?? args.payload.to) as unknown;
    if (typeof effectiveTo === 'string' && effectiveTo.includes('@')) {
      conversationId = await linkedConversationFor(tenantId as never, effectiveTo);
    }
  }
  const action = await createAction(tenantId as never, {
    proposedBy: 'receptionist',
    actionType: 'send_email_reply',
    reviewClass: 'standard',
    confidence: 0.8,
    payload: args.payload,
    ...(conversationId ? { conversationId: conversationId as never } : {}),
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

    const receipts = await listEvents(tenant.id, { eventType: AUTHORITY_RECEIPT_EVENT });
    const shipReceipt = receipts.find(
      (event) => event.payload.action_id === action.id && event.payload.boundary === 'ship',
    );
    expect(shipReceipt?.payload).toMatchObject({
      decision: 'ALLOWED',
      payload_hash: authorityPayloadHash(action.actionType, action.payload),
      capability_classification: 'required',
      required_capabilities: ['google/oauth_access_token'],
      handler_registered: true,
    });
  });

  it('does NOT call the vendor adapter when the ship-time capability gate denies', async () => {
    // Security-critical (GAP-F-001): a credential revoked between
    // approval and ship must block the vendor call. The denied action
    // ends 'failed' with the capability reason, and the sender records
    // zero calls — proving the gate short-circuits before dispatch.
    const tenant = await createTestTenant();
    const action = await approvedAction(tenant.id, {
      payload: {
        to: 'gated@cust.example',
        subject: 'Re: question',
        body: 'This must never reach the vendor.',
      },
    });

    const sender = new StubSender();
    const denyAll = new DenyAllSignet();
    const result = await shipOutboundActions({ emailSender: sender, signet: denyAll });

    // Zero vendor calls for this tenant — no external side effect.
    expect(sender.sends.filter((s) => s.tenantId === tenant.id)).toHaveLength(0);

    // The gate ran for our action.
    expect(denyAll.preflightCalls.some((c) => c.actionType === 'send_email_reply')).toBe(true);

    // The action ends failed with the capability denial as the reason.
    const ourErr = result.errors.find((e) => e.actionId === action.id);
    expect(ourErr?.error).toContain('signet capability denied at ship time');
    expect(ourErr?.error).toContain('missing capability');

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('failed');
    expect(stored.shippedAt).toBeNull();
    expect(stored.rationale).toMatchObject({
      failure_reason: expect.stringContaining('signet capability denied'),
    });

    const receipts = await listEvents(tenant.id, { eventType: AUTHORITY_RECEIPT_EVENT });
    const shipReceipt = receipts.find(
      (event) => event.payload.action_id === action.id && event.payload.boundary === 'ship',
    );
    expect(shipReceipt?.payload).toMatchObject({
      decision: 'DENIED',
      required_capabilities: ['google/oauth_access_token'],
      handler_registered: true,
    });
  });

  it('ships normally when the ship-time capability gate allows (credential present)', async () => {
    // The complement of the denial test: an allow-all signet lets the
    // approved send proceed to the vendor exactly once.
    const tenant = await createTestTenant();
    await approvedAction(tenant.id, {
      payload: { to: 'ok@cust.example', subject: 'Re: hi', body: 'allowed to send' },
    });

    const sender = new StubSender();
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
    await shipOutboundActions({ emailSender: sender, signet: allowAll });
    expect(sender.sends.filter((s) => s.tenantId === tenant.id)).toHaveLength(1);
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

    const receipts = await listEvents(tenant.id, { eventType: AUTHORITY_RECEIPT_EVENT });
    const shipReceipt = receipts.find(
      (event) => event.payload.action_id === action.id && event.payload.boundary === 'ship',
    );
    expect(shipReceipt?.payload.payload_hash).toBe(
      authorityPayloadHash(action.actionType, action.payloadFinal ?? action.payload),
    );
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

  it('quarantines an action when the underlying send throws after dispatch begins', async () => {
    const tenant = await createTestTenant();
    const action = await approvedAction(tenant.id, {
      payload: { to: 'x@y.example', subject: 'hi', body: 'body' },
    });
    const sender = new StubSender();
    sender.failOn = () => true;

    const result = await shipOutboundActions({ emailSender: sender });

    const ourErr = result.errors.find((e) => e.actionId === action.id);
    expect(ourErr?.error).toMatch(/rate limited/);
    expect(result.quarantined).toBe(1);

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('unknown_outcome');
    expect(stored.shippedAt).toBeNull();
    expect(stored.rationale).toMatchObject({
      unknown_outcome_reason: expect.stringContaining('rate limited'),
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
    await provisionEmailCapability(tenant.id as never);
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
      const recipient = `${actionType}@cust.example`;
      const conversationId = await linkedConversationFor(tenant.id, recipient);
      const action = await createAction(tenant.id, {
        proposedBy: 'receptionist',
        actionType,
        reviewClass: 'standard',
        confidence: 0.9,
        conversationId: conversationId as never,
        payload: {
          to: recipient,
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

  it('fails unsupported action types with a distinct receipt instead of looping', async () => {
    const tenant = await createTestTenant();
    const operator = await createOperator(tenant.id, {
      email: 'unsupop@example.com',
      displayName: 'Op',
    });
    const action = await createAction(tenant.id, {
      proposedBy: 'collections',
      actionType: 'issue_refund', // no shipper handler yet
      reviewClass: 'sensitive',
      confidence: 0.7,
      payload: { amountCents: 0, customerId: 'fake' },
    });
    await decideAction(tenant.id, action.id, {
      disposition: 'approved',
      operatorId: operator.id,
    });

    const sender = new StubSender();
    const result = await shipOutboundActions({ emailSender: sender });

    expect(result.failed).toBeGreaterThanOrEqual(1);
    expect(sender.sends.filter((s) => s.tenantId === tenant.id)).toHaveLength(0);

    // The action is terminal, not approved-but-unshipped forever.
    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.shippedAt).toBeNull();
    expect(stored.disposition).toBe('failed');
    expect((stored.rationale as Record<string, unknown>).failure_reason).toContain(
      'unsupported action type',
    );

    const receipts = await listEvents(tenant.id, { eventType: UNSUPPORTED_ACTION_TYPE_EVENT });
    const ours = receipts.find((e) => e.payload.action_id === action.id);
    expect(ours?.actor).toBe('hypervisor:outbound_handler_registry');
    expect(ours?.payload).toMatchObject({
      action_type: 'issue_refund',
      reason_code: 'no_outbound_handler',
      handler_registered: false,
    });

    const authorityReceipts = await listEvents(tenant.id, {
      eventType: AUTHORITY_RECEIPT_EVENT,
    });
    const shipAuthority = authorityReceipts.find(
      (event) => event.payload.action_id === action.id && event.payload.boundary === 'ship',
    );
    expect(shipAuthority?.payload).toMatchObject({
      decision: 'DENIED',
      capability_classification: 'none',
      required_capabilities: [],
      handler_registered: false,
    });
  });

  it('DENY-BY-DEFAULT: refuses an unclassified action type with zero vendor calls', async () => {
    // GAP-F-001 follow-up #1: an action type the capability map does not
    // classify must fail CLOSED at the ship-time gate. Uses the REAL
    // getSignet() (not a stub) so the deny-by-default preflight is what
    // blocks it. The action ends 'failed' with the unclassified reason and
    // the vendor sender records zero calls.
    const tenant = await createTestTenant();
    const operator = await createOperator(tenant.id, {
      email: 'denybydefault@example.com',
      displayName: 'Op',
    });
    const action = await createAction(tenant.id, {
      proposedBy: 'collections',
      // A type no role/plugin registered and the capability map does not
      // classify — exactly the "new/unclassified action type" case.
      actionType: 'wire_funds_to_offshore_account',
      reviewClass: 'sensitive',
      confidence: 0.9,
      payload: { amountCents: 100000 },
    });
    await decideAction(tenant.id, action.id, {
      disposition: 'approved',
      operatorId: operator.id,
    });

    const sender = new StubSender();
    const result = await shipOutboundActions({ emailSender: sender });

    // Zero vendor calls — the gate short-circuited before any dispatch.
    expect(sender.sends.filter((s) => s.tenantId === tenant.id)).toHaveLength(0);

    // The action ends failed with the unclassified-type reason.
    const ourErr = result.errors.find((e) => e.actionId === action.id);
    expect(ourErr?.error).toContain('signet capability denied at ship time');
    expect(ourErr?.error).toContain('unclassified action type');
    expect(ourErr?.error).toContain('wire_funds_to_offshore_account');

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('failed');
    expect(stored.shippedAt).toBeNull();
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
    // Capability is present so the policy gate is the one that fires
    // (the capability gate runs first; this test targets the policy gate).
    await provisionEmailCapability(tenant.id as never);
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
    await withTenant(tenant.id, async (client) => {
      await client.query(`UPDATE actions SET action_type = 'send_quote' WHERE id = $1`, [
        action.id,
      ]);
    });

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

// GAP-F-002: ship-time decision gate. Ship-time is the authoritative
// containment point. The gate re-runs the hypervisor decision with the
// action's CURRENT phase / review-class / confidence, but treats a
// genuine HUMAN approval differently from an un-reviewed AUTO-ship:
//   - human-approved (auto_shipped=false): the approval STANDS. In the
//     test env phase is 1 (apprentice not configured), so the re-run
//     decision is 'queue' — but a human-approved action must NOT be
//     re-queued merely because phase==1. It ships (unless preflight /
//     policy / decision REJECT).
//   - auto-shipped (auto_shipped=true): no human reviewed it, so the
//     re-run must still say 'ship'. Phase-1 (demotion from the phase-3
//     auto-decision) or a re-classification to sensitive flips it to
//     'queue' → the action is requeued for human review, not shipped.
describe('shipOutboundActions — ship-time decision gate (GAP-F-002)', () => {
  it('STILL ships a human-approved action even though the re-run decision is phase-1 queue', async () => {
    // The operator approved this in the review queue (auto_shipped=false).
    // The test env is Phase 1, so a naive decision re-run says 'queue' —
    // but the operator's deliberate approval must stand. It ships.
    const tenant = await createTestTenant();
    const action = await approvedAction(tenant.id, {
      payload: {
        to: 'human@cust.example',
        subject: 'Re: approved by a human',
        body: 'The operator approved this in the queue.',
      },
    });
    expect(action.autoShipped).toBe(false);

    const sender = new StubSender();
    const result = await shipOutboundActions({ emailSender: sender });

    expect(sender.sends.filter((s) => s.tenantId === tenant.id)).toHaveLength(1);
    expect(result.errors.find((e) => e.actionId === action.id)).toBeUndefined();
    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.shippedAt).toBeInstanceOf(Date);
    expect(stored.disposition).toBe('approved');
  });

  it('requeues an AUTO-shipped action whose re-run decision is no longer ship (phase demoted to 1)', async () => {
    // Simulates a phase-3 auto-ship action that since demoted to phase 1.
    // The shipper picks it up (disposition='approved') but, because it
    // was auto-shipped (no human review) and the re-run decision is now
    // 'queue' (phase 1), it is requeued for human review rather than
    // shipped. No vendor call.
    const tenant = await createTestTenant();
    await provisionEmailCapability(tenant.id as never);
    const action = await createAutoShippedAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'routine',
      confidence: 0.95,
      payload: {
        to: 'auto@cust.example',
        subject: 'Re: auto-shipped',
        body: 'This was auto-decided at phase 3, now phase 1.',
      },
    });
    expect(action.autoShipped).toBe(true);
    expect(action.disposition).toBe('approved');

    const sender = new StubSender();
    const result = await shipOutboundActions({ emailSender: sender });

    // No external side effect.
    expect(sender.sends.filter((s) => s.tenantId === tenant.id)).toHaveLength(0);
    // Counted as a requeue, NOT a failure.
    expect(result.requeued).toBeGreaterThanOrEqual(1);
    expect(result.errors.find((e) => e.actionId === action.id)).toBeUndefined();

    // The action is back to pending for human review, auto_shipped cleared.
    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('pending');
    expect(stored.autoShipped).toBe(false);
    expect(stored.shippedAt).toBeNull();
    expect(stored.rationale).toMatchObject({
      ship_time_requeue_reason: expect.stringContaining('phase 1'),
    });
  });

  it('requeues an AUTO-shipped action that re-classifies to sensitive at ship time', async () => {
    // A send_quote auto-shipped at a small amount; the operator (or a
    // payload edit) pushed the effective amount past the large-quote
    // threshold ($5,000), which re-classifies it to sensitive. Even at a
    // phase that would ship routine/standard, sensitive always queues —
    // so the auto-shipped action is requeued.
    const tenant = await createTestTenant();
    await provisionEmailCapability(tenant.id as never);
    const action = await createAutoShippedAction(tenant.id, {
      proposedBy: 'pricing',
      actionType: 'send_quote',
      reviewClass: 'standard',
      confidence: 0.95,
      // Effective payload (no payload_final) re-classifies to sensitive
      // via the large-quote rule.
      payload: { amountCents: 750000, summary: 'big job', to: 'q@cust.example' },
    });
    expect(action.autoShipped).toBe(true);

    const sender = new StubSender();
    const result = await shipOutboundActions({ emailSender: sender });

    expect(result.requeued).toBeGreaterThanOrEqual(1);
    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('pending');
    expect(stored.autoShipped).toBe(false);
    expect(stored.shippedAt).toBeNull();
  });

  it('emits a DISTINCT ship-time decision receipt (action_ship_blocked) on a requeue', async () => {
    // The receipt is NOT the generic action_failed event — it records
    // the hypervisor re-run verdict at the external-mutation moment, with
    // provenance (auto vs human, re-run decision kind, current phase).
    const tenant = await createTestTenant();
    await provisionEmailCapability(tenant.id as never);
    const action = await createAutoShippedAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'routine',
      confidence: 0.95,
      payload: {
        to: 'receipt@cust.example',
        subject: 'Re: receipt',
        body: 'Should produce a ship-time decision receipt.',
      },
    });

    const sender = new StubSender();
    await shipOutboundActions({ emailSender: sender });

    const receipts = await listEvents(tenant.id, { eventType: 'action_ship_blocked' });
    const ours = receipts.find((e) => e.payload.action_id === action.id);
    expect(ours).toBeDefined();
    expect(ours?.actor).toBe('hypervisor:ship_time_gate');
    expect(ours?.payload).toMatchObject({
      outcome: 'requeue',
      auto_shipped: true,
      rerun_decision_kind: 'queue',
      current_phase: 1,
    });

    // And NO generic action_failed event was emitted for it (requeue is
    // not a failure).
    const failures = await listEvents(tenant.id, { eventType: 'action_failed' });
    expect(failures.find((e) => e.payload.action_id === action.id)).toBeUndefined();
  });

  it('REJECTS (fails) an auto-shipped action at ship time when the capability is revoked', async () => {
    // A capability denial is a hard gate for BOTH paths. For an
    // auto-shipped action with no credential, the ship-time gate rejects
    // and the action ends 'failed' (a reject cannot be rescued by human
    // review the way a requeue can). The standalone capability gate fires
    // first with its specific error.
    const tenant = await createTestTenant();
    // Intentionally do NOT provision the email capability.
    const action = await createAutoShippedAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'routine',
      confidence: 0.95,
      payload: {
        to: 'norevoke@cust.example',
        subject: 'Re: no capability',
        body: 'No credential present — must not ship.',
      },
    });

    const sender = new StubSender();
    const result = await shipOutboundActions({ emailSender: sender });

    expect(sender.sends.filter((s) => s.tenantId === tenant.id)).toHaveLength(0);
    const ourErr = result.errors.find((e) => e.actionId === action.id);
    expect(ourErr?.error).toContain('capability');
    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('failed');
    expect(stored.shippedAt).toBeNull();
  });
});
