// Action lifecycle emits events. Every state transition writes an
// append-only row to `events` keyed by action_id, so an auditor can
// reconstruct what happened to an action without reading the actions
// table itself (which carries only the latest disposition).
//
// Each transition is also atomic with its event: the action mutation
// and the event INSERT live in the same transaction, so we never have
// "action without event" or "event without action."

import { afterAll, describe, expect, it } from 'vitest';
import {
  type ActionId,
  createAction,
  decideAction,
  markActionFailed,
  markActionShipped,
  markAutoShipped,
} from '../../../src/persistence/actions.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { authorityPayloadHash } from '../../../src/persistence/authority-receipts.js';
import { createOperator } from '../../../src/persistence/operators.js';
import { withTenant } from '../../../src/persistence/tenant-context.js';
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

interface EventRow {
  readonly event_type: string;
  readonly actor: string;
  readonly payload: Record<string, unknown>;
  readonly occurred_at: Date;
}

async function eventsForAction(
  tenantId: ReturnType<typeof createTestTenant> extends Promise<{ id: infer I }> ? I : never,
  actionId: ActionId,
): Promise<readonly EventRow[]> {
  return withTenant(tenantId as never, async (client) => {
    const result = await client.query<EventRow>(
      `SELECT event_type, actor, payload, occurred_at
         FROM events
        WHERE payload->>'action_id' = $1
        ORDER BY chain_seq ASC`,
      [actionId],
    );
    return result.rows;
  });
}

describe('action lifecycle emits events', () => {
  it('createAction emits action_proposed with the agent role as actor', async () => {
    const tenant = await createTestTenant();
    const payload = { to: 'a@b.example', subject: 'hi', body: 'x' };
    const action = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.8,
      payload,
      proposalAuthority: {
        allowed: true,
        capabilityClassification: 'required',
        requiredCapabilities: ['google/oauth_access_token'],
      },
    });
    const events = await eventsForAction(tenant.id, action.id);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      event_type: 'action_proposed',
      actor: 'agent:receptionist',
    });
    expect(events[0]?.payload).toMatchObject({
      action_type: 'send_email_reply',
      review_class: 'standard',
      disposition: 'pending',
    });
    expect(events[1]).toMatchObject({
      event_type: 'security.authority_receipt',
      actor: 'hypervisor:proposal_authority',
      payload: {
        action_id: action.id,
        action_type: 'send_email_reply',
        boundary: 'proposal',
        decision: 'ALLOWED',
        source: 'signet_preflight',
        payload_hash: authorityPayloadHash('send_email_reply', payload),
        capability_classification: 'required',
        required_capabilities: ['google/oauth_access_token'],
      },
    });
  });

  it('decideAction emits action_decided with operator as actor', async () => {
    const tenant = await createTestTenant();
    const operator = await createOperator(tenant.id, {
      email: 'op-decide@example.com',
      displayName: 'Op',
    });
    const action = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.8,
      payload: { body: 'x' },
    });
    await decideAction(tenant.id, action.id, {
      disposition: 'approved',
      operatorId: operator.id,
    });
    const events = await eventsForAction(tenant.id, action.id);
    expect(events.map((e) => e.event_type)).toEqual([
      'action_proposed',
      'security.authority_receipt',
      'action_decided',
    ]);
    const decided = events[2];
    expect(decided?.actor).toBe(`operator:${operator.id}`);
    expect(decided?.payload).toMatchObject({ disposition: 'approved', edited: false });
  });

  it('records edited=true when the operator changed the payload', async () => {
    const tenant = await createTestTenant();
    const operator = await createOperator(tenant.id, {
      email: 'op-edit@example.com',
      displayName: 'OpEdit',
    });
    const action = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.8,
      payload: { body: 'orig' },
    });
    await decideAction(tenant.id, action.id, {
      disposition: 'edited',
      operatorId: operator.id,
      payloadFinal: { body: 'edited' },
    });
    const events = await eventsForAction(tenant.id, action.id);
    const decided = events.find((e) => e.event_type === 'action_decided');
    expect(decided?.payload).toMatchObject({ disposition: 'edited', edited: true });
  });

  it('markActionShipped emits action_shipped with system actor and external_send_id', async () => {
    const tenant = await createTestTenant();
    const operator = await createOperator(tenant.id, {
      email: 'op-ship@example.com',
      displayName: 'OpShip',
    });
    const action = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.8,
      payload: { body: 'x' },
    });
    await decideAction(tenant.id, action.id, {
      disposition: 'approved',
      operatorId: operator.id,
    });
    await markActionShipped(tenant.id, action.id, 'gmail-msg-42');

    const events = await eventsForAction(tenant.id, action.id);
    expect(events.map((e) => e.event_type)).toEqual([
      'action_proposed',
      'security.authority_receipt',
      'action_decided',
      'action_shipped',
    ]);
    const shipped = events[3];
    expect(shipped?.actor).toBe('system');
    expect(shipped?.payload).toMatchObject({ external_send_id: 'gmail-msg-42' });
  });

  it('markActionFailed emits action_failed with the reason on the payload', async () => {
    const tenant = await createTestTenant();
    const operator = await createOperator(tenant.id, {
      email: 'op-fail@example.com',
      displayName: 'OpFail',
    });
    const action = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.8,
      payload: { body: 'x' },
    });
    await decideAction(tenant.id, action.id, {
      disposition: 'approved',
      operatorId: operator.id,
    });
    await markActionFailed(tenant.id, action.id, 'gmail send 503');

    const events = await eventsForAction(tenant.id, action.id);
    const failed = events.find((e) => e.event_type === 'action_failed');
    expect(failed?.actor).toBe('system');
    expect(failed?.payload).toMatchObject({ reason: 'gmail send 503' });
  });

  it('markAutoShipped emits action_shipped_auto', async () => {
    const tenant = await createTestTenant();
    const action = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_appointment_confirmation',
      reviewClass: 'routine',
      confidence: 1,
      payload: { body: 'auto' },
    });
    await markAutoShipped(tenant.id, action.id);
    const events = await eventsForAction(tenant.id, action.id);
    expect(events.map((e) => e.event_type)).toEqual([
      'action_proposed',
      'security.authority_receipt',
      'action_shipped_auto',
    ]);
    expect(events[2]?.actor).toBe('system');
    expect(events[2]?.payload).toMatchObject({ review_class: 'routine' });
  });

  it('atomicity: a failed mutation rolls back the corresponding event INSERT', async () => {
    // Use markActionShipped against a not-yet-approved action to force
    // the throw inside the transaction. The throw rolls back the
    // BEGIN/COMMIT block, so no action_shipped event should land.
    const tenant = await createTestTenant();
    const action = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.8,
      payload: { body: 'pending' },
    });
    await expect(markActionShipped(tenant.id, action.id, 'should-not-stick')).rejects.toThrow(
      /not approved|already shipped/,
    );

    const events = await eventsForAction(tenant.id, action.id);
    expect(events.map((e) => e.event_type)).toEqual([
      'action_proposed',
      'security.authority_receipt',
    ]);
  });

  it('correlation_id from the action threads through to the event', async () => {
    const tenant = await createTestTenant();
    const correlationId = '00000000-0000-0000-0000-000000000abc';
    const action = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.8,
      payload: { body: 'x' },
      correlationId,
    });
    const events = await withTenant(tenant.id, async (client) =>
      client.query<{ correlation_id: string | null }>(
        `SELECT correlation_id FROM events WHERE payload->>'action_id' = $1`,
        [action.id],
      ),
    );
    expect(events.rows[0]?.correlation_id).toBe(correlationId);
  });
});
