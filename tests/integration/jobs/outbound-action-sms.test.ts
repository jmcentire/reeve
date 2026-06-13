// Outbound shipper for send_sms_reply. Mirrors the email send-shipper
// test using a memory telephony adapter as the vendor stub.

import { afterAll, describe, expect, it } from 'vitest';
import type {
  TenantEmailSender,
  TenantOutboundEmail,
  TenantOutboundResult,
} from '../../../src/adapters/email/tenant-sender-interface.js';
import { MemoryTelephony } from '../../../src/adapters/telephony/memory.js';
import { shipOutboundActions } from '../../../src/jobs/outbound-action.js';
import { createAction, decideAction, getActionById } from '../../../src/persistence/actions.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { createOperator } from '../../../src/persistence/operators.js';
import { getSignet } from '../../../src/signet/stub.js';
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

class NeverSender implements TenantEmailSender {
  readonly vendor = 'noop';
  async send(_args: {
    tenantId: string;
    message: TenantOutboundEmail;
  }): Promise<TenantOutboundResult> {
    throw new Error('email sender should not be called for SMS-only tests');
  }
}

async function approvedSmsAction(
  tenantId: ReturnType<typeof createTestTenant> extends Promise<{ id: infer I }> ? I : never,
  payload: Record<string, unknown>,
) {
  // Give the tenant the Telnyx capability the SMS send path requires so
  // the ship-time Signet hard-gate (GAP-F-001) allows the action.
  await getSignet().put({
    tenantId: tenantId as never,
    vendor: 'telnyx',
    credentialKey: 'sender_number',
    value: '+15555550100',
  });
  const operator = await createOperator(tenantId as never, {
    email: `op-${Math.random().toString(36).slice(2, 6)}@example.com`,
    displayName: 'Op',
  });
  const action = await createAction(tenantId as never, {
    proposedBy: 'receptionist',
    actionType: 'send_sms_reply',
    reviewClass: 'standard',
    confidence: 0.7,
    payload,
  });
  await decideAction(tenantId as never, action.id, {
    disposition: 'approved',
    operatorId: operator.id,
  });
  return mustBeDefined(await getActionById(tenantId as never, action.id));
}

describe('shipOutboundActions (send_sms_reply)', () => {
  it('ships an approved send_sms_reply via the telephony adapter and marks shipped_at', async () => {
    const tenant = await createTestTenant();
    const action = await approvedSmsAction(tenant.id, {
      to: '+15555550199',
      body: 'Tuesday at 2 works.',
    });

    const telephony = new MemoryTelephony('+15555550100');
    await shipOutboundActions({ emailSender: new NeverSender(), telephony });

    const ours = telephony.sends.filter((s) => s.tenantId === tenant.id);
    expect(ours).toHaveLength(1);
    expect(ours[0]).toMatchObject({
      to: '+15555550199',
      body: 'Tuesday at 2 works.',
    });

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.shippedAt).toBeInstanceOf(Date);
    expect(stored.externalSendId).toMatch(/^mem-/);
    expect(stored.disposition).toBe('approved');
  });

  it('holds send_sms_reply when no telephony adapter is provided', async () => {
    const tenant = await createTestTenant();
    const action = await approvedSmsAction(tenant.id, {
      to: '+15555550199',
      body: 'no telephony',
    });

    const result = await shipOutboundActions({ emailSender: new NeverSender() });
    expect(result.skippedDependencyUnavailable).toBeGreaterThanOrEqual(1);

    // Action stays approved + un-shipped so it can run once telephony is wired.
    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.shippedAt).toBeNull();
    expect(stored.disposition).toBe('approved');
  });

  it('throws (and the shipper marks the action failed) when the SMS payload is missing required fields', async () => {
    const tenant = await createTestTenant();
    const action = await approvedSmsAction(tenant.id, {
      to: '+15555550199',
      // body missing
    });

    const telephony = new MemoryTelephony('+15555550100');
    await shipOutboundActions({ emailSender: new NeverSender(), telephony });

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('failed');
    expect((stored.rationale as Record<string, unknown>).failure_reason).toMatch(
      /missing required fields/,
    );
  });

  it('uses payload_final over payload when the operator edited the SMS draft', async () => {
    const tenant = await createTestTenant();
    await getSignet().put({
      tenantId: tenant.id,
      vendor: 'telnyx',
      credentialKey: 'sender_number',
      value: '+15555550100',
    });
    const operator = await createOperator(tenant.id, {
      email: 'op-edit-sms@example.com',
      displayName: 'OpEdit',
    });
    const action = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_sms_reply',
      reviewClass: 'standard',
      confidence: 0.7,
      payload: { to: '+15555550199', body: 'original' },
    });
    await decideAction(tenant.id, action.id, {
      disposition: 'edited',
      operatorId: operator.id,
      payloadFinal: { to: '+15555550199', body: 'operator-edited' },
    });

    const telephony = new MemoryTelephony('+15555550100');
    await shipOutboundActions({ emailSender: new NeverSender(), telephony });

    const sent = telephony.sends.find((s) => s.tenantId === tenant.id);
    expect(sent?.body).toBe('operator-edited');
  });
});
