// Actions persistence: create, read, list, decide, mark auto-shipped,
// mark failed. RLS isolation verified — same as every other business
// table. The hypervisor decision logic is exercised in unit tests; this
// suite is just the data layer.

import { afterAll, describe, expect, it } from 'vitest';
import {
  type ActionId,
  createAction,
  decideAction,
  getActionById,
  listPendingActions,
  markActionFailed,
  markAutoShipped,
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

describe('actions persistence', () => {
  it('inserts a pending action with structured payload + rationale', async () => {
    const tenant = await createTestTenant();
    const { customerId } = await findOrCreateCustomerByEmail(tenant.id, 'bob@cust.example');

    const action = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.82,
      payload: { to: 'bob@cust.example', body: 'Got it, Tuesday at 2 works.' },
      rationale: { observed_intent: 'confirm_appointment_time' },
      customerId,
    });

    expect(action.disposition).toBe('pending');
    expect(action.proposedBy).toBe('receptionist');
    expect(action.confidence).toBeCloseTo(0.82);
    expect(action.payload).toEqual({
      to: 'bob@cust.example',
      body: 'Got it, Tuesday at 2 works.',
    });
    expect(action.rationale).toEqual({ observed_intent: 'confirm_appointment_time' });

    const fetched = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(fetched.id).toBe(action.id);
  });

  it('lists pending actions oldest-first; auto-shipped/decided are excluded', async () => {
    const tenant = await createTestTenant();
    const { customerId } = await findOrCreateCustomerByEmail(tenant.id, 'pending@cust.example');

    const a1 = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.7,
      payload: { body: 'a1' },
      customerId,
    });
    const a2 = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.7,
      payload: { body: 'a2' },
      customerId,
    });
    const a3 = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_appointment_confirmation',
      reviewClass: 'routine',
      confidence: 1,
      payload: { body: 'a3' },
      customerId,
    });
    await markAutoShipped(tenant.id, a3.id);

    const pending = await listPendingActions(tenant.id);
    const ids = pending.map((p) => p.id);
    expect(ids).toContain(a1.id);
    expect(ids).toContain(a2.id);
    expect(ids).not.toContain(a3.id);
    // oldest first
    expect(ids.indexOf(a1.id)).toBeLessThan(ids.indexOf(a2.id));
  });

  it('listPendingActions can filter by customerId', async () => {
    const tenant = await createTestTenant();
    const a = await findOrCreateCustomerByEmail(tenant.id, 'a@cust.example');
    const b = await findOrCreateCustomerByEmail(tenant.id, 'b@cust.example');

    const aAction = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.8,
      payload: { body: 'for a' },
      customerId: a.customerId,
    });
    await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.8,
      payload: { body: 'for b' },
      customerId: b.customerId,
    });

    const justA = await listPendingActions(tenant.id, { customerId: a.customerId });
    expect(justA).toHaveLength(1);
    expect(justA[0]?.id).toBe(aAction.id);
  });

  it('decideAction: approved transitions pending → approved with operator + decided_at set', async () => {
    const tenant = await createTestTenant();
    const operator = await createOperator(tenant.id, {
      email: 'op@example.com',
      displayName: 'Op',
    });
    const action = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.8,
      payload: { body: 'hi' },
    });

    const decided = await decideAction(tenant.id, action.id, {
      disposition: 'approved',
      operatorId: operator.id,
    });
    expect(decided.disposition).toBe('approved');
    expect(decided.operatorId).toBe(operator.id);
    expect(decided.decidedAt).toBeInstanceOf(Date);
    expect(decided.payloadFinal).toBeNull();
  });

  it('decideAction: edited carries payload_final', async () => {
    const tenant = await createTestTenant();
    const operator = await createOperator(tenant.id, {
      email: 'op2@example.com',
      displayName: 'Op2',
    });
    const action = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.8,
      payload: { body: 'draft' },
    });

    const decided = await decideAction(tenant.id, action.id, {
      disposition: 'edited',
      operatorId: operator.id,
      payloadFinal: { body: 'edited final body' },
    });
    expect(decided.disposition).toBe('edited');
    expect(decided.payloadFinal).toEqual({ body: 'edited final body' });
  });

  it('decideAction: rejected does not require payload_final', async () => {
    const tenant = await createTestTenant();
    const operator = await createOperator(tenant.id, {
      email: 'op3@example.com',
      displayName: 'Op3',
    });
    const action = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.8,
      payload: { body: 'draft' },
    });

    const decided = await decideAction(tenant.id, action.id, {
      disposition: 'rejected',
      operatorId: operator.id,
    });
    expect(decided.disposition).toBe('rejected');
  });

  it('decideAction throws when the action is not pending', async () => {
    const tenant = await createTestTenant();
    const operator = await createOperator(tenant.id, {
      email: 'op4@example.com',
      displayName: 'Op4',
    });
    const action = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.8,
      payload: { body: 'draft' },
    });
    await decideAction(tenant.id, action.id, {
      disposition: 'approved',
      operatorId: operator.id,
    });
    await expect(
      decideAction(tenant.id, action.id, {
        disposition: 'rejected',
        operatorId: operator.id,
      }),
    ).rejects.toThrow(/not pending/);
  });

  it('markAutoShipped transitions pending → shipped_auto with no operator', async () => {
    const tenant = await createTestTenant();
    const action = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_appointment_confirmation',
      reviewClass: 'routine',
      confidence: 1,
      payload: { body: 'confirmed' },
    });
    const shipped = await markAutoShipped(tenant.id, action.id);
    expect(shipped.disposition).toBe('shipped_auto');
    expect(shipped.operatorId).toBeNull();
    expect(shipped.decidedAt).toBeInstanceOf(Date);
  });

  it('markActionFailed records the failure reason in the rationale', async () => {
    const tenant = await createTestTenant();
    const operator = await createOperator(tenant.id, {
      email: 'op5@example.com',
      displayName: 'Op5',
    });
    const action = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.8,
      payload: { body: 'shipped body' },
      rationale: { observed_intent: 'confirm_appointment_time' },
    });
    await decideAction(tenant.id, action.id, {
      disposition: 'approved',
      operatorId: operator.id,
    });
    const failed = await markActionFailed(tenant.id, action.id, 'gmail send 503');
    expect(failed.disposition).toBe('failed');
    expect(failed.rationale).toMatchObject({
      observed_intent: 'confirm_appointment_time',
      failure_reason: 'gmail send 503',
    });
  });

  it('markActionFailed refuses to overwrite terminal states (rejected, failed) or pre-decision pending', async () => {
    const tenant = await createTestTenant();
    const operator = await createOperator(tenant.id, {
      email: 'op-fail-guard@example.com',
      displayName: 'OpFG',
    });

    // pending → fail should throw
    const pending = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.8,
      payload: { body: 'pending' },
    });
    await expect(markActionFailed(tenant.id, pending.id, 'nope')).rejects.toThrow(
      /not in a failable state/,
    );

    // rejected → fail should throw (operator's reject is a terminal decision)
    const rejected = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.8,
      payload: { body: 'rejected' },
    });
    await decideAction(tenant.id, rejected.id, {
      disposition: 'rejected',
      operatorId: operator.id,
    });
    await expect(markActionFailed(tenant.id, rejected.id, 'too late')).rejects.toThrow(
      /not in a failable state/,
    );

    // already-failed → second fail should throw (no duplicate audit row)
    const willFail = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.8,
      payload: { body: 'will-fail' },
    });
    await decideAction(tenant.id, willFail.id, {
      disposition: 'approved',
      operatorId: operator.id,
    });
    await markActionFailed(tenant.id, willFail.id, 'first failure');
    await expect(markActionFailed(tenant.id, willFail.id, 'second failure')).rejects.toThrow(
      /not in a failable state/,
    );
  });

  it('isolates actions across tenants (RLS)', async () => {
    const tenantA = await createTestTenant('A');
    const tenantB = await createTestTenant('B');
    const inA = await createAction(tenantA.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.8,
      payload: { body: 'A' },
    });
    const seenFromB = await getActionById(tenantB.id, inA.id);
    expect(seenFromB).toBeNull();
    const fromA = await getActionById(tenantA.id, inA.id);
    expect(fromA?.id).toBe(inA.id);
  });

  it('persists conversation_id and correlation_id when supplied', async () => {
    const tenant = await createTestTenant();
    const { customerId } = await findOrCreateCustomerByEmail(tenant.id, 'corr@cust.example');
    const conv = await createConversation(tenant.id, {
      customerId,
      externalThreadId: 'thr-corr',
      externalThreadVendor: 'google',
    });
    const action = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.8,
      payload: { body: 'with refs' },
      customerId,
      conversationId: conv.id,
      correlationId: '00000000-0000-0000-0000-000000000abc',
    });
    expect(action.conversationId).toBe(conv.id);
    expect(action.correlationId).toBe('00000000-0000-0000-0000-000000000abc');
  });
});

// Helper: ensure the ActionId brand passes through for the tests that
// would otherwise need toCustomerId etc.
const _typecheck: ActionId = '00000000-0000-0000-0000-000000000000' as ActionId;
void _typecheck;
