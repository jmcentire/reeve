// SaaS provisioning core — the per-TENANT authority gate in the outbound
// shipper. Proves the shipper REFUSES to ship for a tenant whose
// effective_external_authority is denied (non-active / unprovisioned /
// billing-blocked / keys-unhealthy), making ZERO vendor calls, and that the
// action is HELD (not failed, not dropped) so it ships once authority returns.
//
// This is the per-tenant dimension composing ON TOP OF the per-system F-008
// system_mode gate (covered by observability/system-mode-load-bearing.test.ts).

import { afterAll, describe, expect, it } from 'vitest';
import type {
  TenantEmailSender,
  TenantOutboundEmail,
  TenantOutboundResult,
} from '../../../src/adapters/email/tenant-sender-interface.js';
import type { LifecycleActor } from '../../../src/domain/tenant-lifecycle.js';
import type { TenantId } from '../../../src/domain/types.js';
import { shipOutboundActions } from '../../../src/jobs/outbound-action.js';
import {
  resumeTenant,
  setBillingState,
  setProvisioningState,
  setSecurityState,
  suspendTenant,
} from '../../../src/jobs/provisioning-service.js';
import {
  type Action,
  createAction,
  decideAction,
  getActionById,
} from '../../../src/persistence/actions.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { listEvents } from '../../../src/persistence/events.js';
import { createOperator, lookupOperatorByEmail } from '../../../src/persistence/operators.js';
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

const admin: LifecycleActor = { kind: 'platform_admin', id: 'founder' };

class CountingSender implements TenantEmailSender {
  readonly vendor = 'google';
  sends: { tenantId: string; message: TenantOutboundEmail }[] = [];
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

// Give the tenant the Google capability + create an approved email action.
async function approvedEmailAction(tenantId: TenantId): Promise<Action> {
  await getSignet().put({
    tenantId,
    vendor: 'google',
    credentialKey: 'oauth_access_token',
    value: 'ya29.test-token',
  });
  // Find-or-create the owner by a deterministic per-tenant email:
  // operators_one_owner_per_tenant means this helper can be called more than
  // once per tenant (to queue a second action) without minting a duplicate
  // owner. lookupOperatorByEmail is status-independent.
  const ownerEmail = `owner-${tenantId}@example.com`;
  const operator =
    (await lookupOperatorByEmail(ownerEmail)) ??
    (await createOperator(tenantId, { email: ownerEmail, displayName: 'Op' }));
  // SEQ7 fail-closed: link the action to the customer whose address it targets
  // so the authorized-tenant path actually reaches the vendor (the deferral
  // tests short-circuit at the authority gate before the recipient check).
  const conversationId = await linkedConversationFor(tenantId, 'cust@example.com');
  const action = await createAction(tenantId, {
    proposedBy: 'receptionist',
    actionType: 'send_email_reply',
    reviewClass: 'standard',
    confidence: 0.9,
    conversationId: conversationId as never,
    payload: { to: 'cust@example.com', subject: 'Re: hi', body: 'should not reach vendor' },
  });
  await decideAction(tenantId, action.id, { disposition: 'approved', operatorId: operator.id });
  return mustBeDefined(await getActionById(tenantId, action.id));
}

describe('outbound shipper — per-tenant authority gate', () => {
  it('REFUSES to ship for a SUSPENDED tenant: zero vendor calls, action held (not failed)', async () => {
    const tenant = await createTestTenant();
    const action = await approvedEmailAction(tenant.id);
    await suspendTenant({ actor: admin, tenantId: tenant.id });

    const sender = new CountingSender();
    const result = await shipOutboundActions({ emailSender: sender });

    // Zero vendor calls for this tenant — no external side effect.
    expect(sender.sends.filter((s) => s.tenantId === tenant.id)).toHaveLength(0);
    // Counted as a tenant-authority deferral, not a failure.
    expect(result.skippedTenantAuthority).toBeGreaterThanOrEqual(1);
    expect(result.errors.find((e) => e.actionId === action.id)).toBeUndefined();

    // Human-approved action is HELD (still approved, un-shipped) — not dropped,
    // not failed — so it ships once the tenant is resumed.
    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('approved');
    expect(stored.shippedAt).toBeNull();
  });

  it('REFUSES to ship for an UNPROVISIONED tenant: zero vendor calls', async () => {
    const tenant = await createTestTenant();
    await approvedEmailAction(tenant.id);
    await setProvisioningState({
      actor: admin,
      tenantId: tenant.id,
      provisioningState: 'unprovisioned',
    });

    const sender = new CountingSender();
    const result = await shipOutboundActions({ emailSender: sender });
    expect(sender.sends.filter((s) => s.tenantId === tenant.id)).toHaveLength(0);
    expect(result.skippedTenantAuthority).toBeGreaterThanOrEqual(1);
  });

  it('REFUSES to ship for a BILLING-BLOCKED (past_due) tenant: zero vendor calls', async () => {
    const tenant = await createTestTenant();
    await approvedEmailAction(tenant.id);
    await setBillingState({ actor: admin, tenantId: tenant.id, billingState: 'past_due' });

    const sender = new CountingSender();
    const result = await shipOutboundActions({ emailSender: sender });
    expect(sender.sends.filter((s) => s.tenantId === tenant.id)).toHaveLength(0);
    expect(result.skippedTenantAuthority).toBeGreaterThanOrEqual(1);
  });

  it('REFUSES to ship for a KEYS-UNHEALTHY tenant: zero vendor calls', async () => {
    const tenant = await createTestTenant();
    await approvedEmailAction(tenant.id);
    await setSecurityState({ actor: admin, tenantId: tenant.id, securityState: 'keys_missing' });

    const sender = new CountingSender();
    const result = await shipOutboundActions({ emailSender: sender });
    expect(sender.sends.filter((s) => s.tenantId === tenant.id)).toHaveLength(0);
    expect(result.skippedTenantAuthority).toBeGreaterThanOrEqual(1);
  });

  it('SHIPS for a fully authorized tenant, then HOLDS after suspension, then SHIPS again after resume', async () => {
    const tenant = await createTestTenant(); // active + ready + billing active + healthy
    const action1 = await approvedEmailAction(tenant.id);

    const sender = new CountingSender();
    // 1. Authorized → action1 ships.
    await shipOutboundActions({ emailSender: sender });
    expect(sender.sends.filter((s) => s.tenantId === tenant.id)).toHaveLength(1);
    expect(mustBeDefined(await getActionById(tenant.id, action1.id)).shippedAt).toBeInstanceOf(
      Date,
    );

    // 2. Suspend → a freshly-approved action2 is HELD: no new vendor call,
    //    left approved+unshipped, and a DISTINCT authority-denied receipt fires.
    await suspendTenant({ actor: admin, tenantId: tenant.id });
    const action2 = await approvedEmailAction(tenant.id);
    const suspendResult = await shipOutboundActions({ emailSender: sender });
    expect(sender.sends.filter((s) => s.tenantId === tenant.id)).toHaveLength(1); // still 1 — no new send
    expect(suspendResult.skippedTenantAuthority).toBeGreaterThanOrEqual(1);
    const held = mustBeDefined(await getActionById(tenant.id, action2.id));
    expect(held.disposition).toBe('approved');
    expect(held.shippedAt).toBeNull();
    const events = await listEvents(tenant.id, { limit: 50 });
    expect(events.some((e) => e.eventType === 'security.tenant_authority_denied')).toBe(true);

    // 3. Resume → authority returns and a freshly-approved action ships
    //    immediately. (The held action2 also ships once its F-007 ship-lease
    //    window expires — covered by the lease tests; not re-asserted here to
    //    avoid a multi-minute wait. Releasing the lease on a HOLD so action2
    //    retries promptly is a tracked follow-up.)
    await resumeTenant({ actor: admin, tenantId: tenant.id });
    const action3 = await approvedEmailAction(tenant.id);
    await shipOutboundActions({ emailSender: sender });
    expect(sender.sends.filter((s) => s.tenantId === tenant.id)).toHaveLength(2);
    expect(mustBeDefined(await getActionById(tenant.id, action3.id)).shippedAt).toBeInstanceOf(
      Date,
    );
  });
});
