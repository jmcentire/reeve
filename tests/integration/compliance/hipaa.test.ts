// HIPAA component end-to-end. Verifies:
//   - Component registry has the component with all 8 layers declared
//   - Activation persists per-tenant (with operator_actions blocking)
//   - Outbound SMS containing PHI is rejected when HIPAA active
//   - Outbound email containing PHI is rejected when HIPAA active
//   - PHI in the email subject (notification-preview surface) blocks
//   - Non-PHI sends proceed normally
//   - Inactive component is a no-op (no PHI gate)

import { afterAll, describe, expect, it } from 'vitest';
import type {
  TenantEmailSender,
  TenantOutboundEmail,
  TenantOutboundResult,
} from '../../../src/adapters/email/tenant-sender-interface.js';
import { MemoryTelephony } from '../../../src/adapters/telephony/memory.js';
import { HIPAA_COMPONENT_ID } from '../../../src/compliance/hipaa.js';
import { getComplianceComponent } from '../../../src/compliance/registry.js';
import { shipOutboundActions } from '../../../src/jobs/outbound-action.js';
import {
  type Action,
  createAction,
  decideAction,
  getActionById,
} from '../../../src/persistence/actions.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { findOrCreateCustomerByEmail } from '../../../src/persistence/customer-emails.js';
import {
  attachPhoneToCustomer,
  findOrCreateCustomerByPhone,
} from '../../../src/persistence/customer-phones.js';
import { createOperator } from '../../../src/persistence/operators.js';
import { activateComponentForTenant } from '../../../src/persistence/tenant-compliance.js';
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

class StubEmailSender implements TenantEmailSender {
  readonly vendor = 'google';
  sends: { tenantId: string; message: TenantOutboundEmail }[] = [];
  async send(args: {
    tenantId: string;
    message: TenantOutboundEmail;
  }): Promise<TenantOutboundResult> {
    this.sends.push({ tenantId: args.tenantId, message: args.message });
    return {
      externalId: `gmail-${this.sends.length}`,
      externalThreadId: `gmail-thr-${this.sends.length}`,
    };
  }
}

async function approvedAction(
  tenantId: ReturnType<typeof createTestTenant> extends Promise<{ id: infer I }> ? I : never,
  args: {
    actionType: 'send_sms_reply' | 'send_email_reply';
    payload: Record<string, unknown>;
  },
): Promise<Action> {
  // Provision the capability the action's send path requires so the
  // Signet ship-time hard-gate (GAP-F-001) passes and the HIPAA PHI
  // gate is the one under test.
  await getSignet().put(
    args.actionType === 'send_sms_reply'
      ? {
          tenantId: tenantId as never,
          vendor: 'telnyx',
          credentialKey: 'sender_number',
          value: '+15555550100',
        }
      : {
          tenantId: tenantId as never,
          vendor: 'google',
          credentialKey: 'oauth_access_token',
          value: 'ya29.test-token',
        },
  );
  const operator = await createOperator(tenantId as never, {
    email: `op-${Math.random().toString(36).slice(2, 8)}@example.com`,
    displayName: 'Op',
  });
  // SEQ7 fail-closed: an email reply must be linked to the customer whose
  // address it targets, or the recipient check refuses the send BEFORE the
  // HIPAA PHI gate under test can fire. (SMS uses no email recipient check.)
  const emailTo = args.payload.to;
  const emailLinkage =
    args.actionType === 'send_email_reply' && typeof emailTo === 'string' && emailTo.includes('@')
      ? { conversationId: (await linkedConversationFor(tenantId as never, emailTo)) as never }
      : {};
  const action = await createAction(tenantId as never, {
    proposedBy: 'receptionist',
    actionType: args.actionType,
    reviewClass: 'standard',
    confidence: 0.85,
    payload: args.payload,
    ...emailLinkage,
  });
  await decideAction(tenantId as never, action.id, {
    disposition: 'approved',
    operatorId: operator.id,
  });
  return mustBeDefined(await getActionById(tenantId as never, action.id));
}

describe('HIPAA component registry', () => {
  it('is registered with all eight compliance layers declared', () => {
    const spec = mustBeDefined(getComplianceComponent(HIPAA_COMPONENT_ID));
    expect(spec.id).toBe('hipaa');
    expect(spec.layers).toEqual(
      expect.arrayContaining([
        'prompt',
        'capability',
        'review_class',
        'logging',
        'audit',
        'retention',
        'onboarding',
        'vendor',
      ]),
    );
  });

  it('declares operator-side actions including BAA signing (blocks activation)', () => {
    const spec = mustBeDefined(getComplianceComponent(HIPAA_COMPONENT_ID));
    const baa = spec.operatorActions.find((a) => a.id === 'sign_baa');
    expect(baa).toBeDefined();
    expect(baa?.blocks).toBe('activation');
    expect(baa?.resolveVia).toBe('document_signature');
  });

  it('bundles with TCPA and state mental-health licensing', () => {
    const spec = mustBeDefined(getComplianceComponent(HIPAA_COMPONENT_ID));
    expect(spec.bundles).toContain('tcpa');
    expect(spec.bundles).toContain('state_mental_health_licensing');
  });
});

describe('HIPAA — pending_operator_action gate', () => {
  it("can be activated in 'pending_operator_action' state until BAA is signed", async () => {
    const tenant = await createTestTenant();
    const component = await activateComponentForTenant(tenant.id, {
      componentId: HIPAA_COMPONENT_ID,
      initialState: 'pending_operator_action',
    });
    expect(component.state).toBe('pending_operator_action');
    expect(component.activatedAt).toBeNull();
  });

  it('transitions to active when re-activated after BAA signing', async () => {
    const tenant = await createTestTenant();
    await activateComponentForTenant(tenant.id, {
      componentId: HIPAA_COMPONENT_ID,
      initialState: 'pending_operator_action',
      operatorConfig: { baa_signed: false },
    });
    const upgraded = await activateComponentForTenant(tenant.id, {
      componentId: HIPAA_COMPONENT_ID,
      operatorConfig: { baa_signed: true, baa_signed_at: new Date().toISOString() },
    });
    expect(upgraded.state).toBe('active');
    expect(upgraded.activatedAt).not.toBeNull();
    expect(upgraded.operatorConfig.baa_signed).toBe(true);
  });
});

describe('HIPAA — outbound SMS PHI gate', () => {
  it('rejects send_sms_reply containing PHI keywords when active', async () => {
    const tenant = await createTestTenant();
    const phone = '+15551240001';
    await activateComponentForTenant(tenant.id, { componentId: HIPAA_COMPONENT_ID });
    const customer = await findOrCreateCustomerByPhone(tenant.id, phone);
    await attachPhoneToCustomer(tenant.id, customer.customerId, phone);

    const action = await approvedAction(tenant.id, {
      actionType: 'send_sms_reply',
      payload: {
        to: phone,
        body: "Yes, your prescription for Zoloft is ready. We'll discuss your anxiety at the next session.",
      },
    });

    const telephony = new MemoryTelephony();
    await shipOutboundActions({ emailSender: new StubEmailSender(), telephony });

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('failed');
    expect(stored.rationale).toMatchObject({
      failure_reason: expect.stringMatching(/hipaa.*PHI/i),
    });
    expect(telephony.sends).toHaveLength(0);
  });

  it('allows clean (no-PHI) send_sms_reply when active', async () => {
    const tenant = await createTestTenant();
    const phone = '+15551240002';
    await activateComponentForTenant(tenant.id, { componentId: HIPAA_COMPONENT_ID });
    const customer = await findOrCreateCustomerByPhone(tenant.id, phone);
    await attachPhoneToCustomer(tenant.id, customer.customerId, phone);

    const action = await approvedAction(tenant.id, {
      actionType: 'send_sms_reply',
      payload: {
        to: phone,
        body: 'Confirmed for Tuesday at 2pm. See you then.',
      },
    });

    const telephony = new MemoryTelephony();
    await shipOutboundActions({ emailSender: new StubEmailSender(), telephony });

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.shippedAt).toBeInstanceOf(Date);
    expect(telephony.sends).toHaveLength(1);
  });
});

describe('HIPAA — outbound email PHI gate', () => {
  it('rejects send_email_reply with PHI in the body', async () => {
    const tenant = await createTestTenant();
    const email = 'patient1@cust.example';
    await activateComponentForTenant(tenant.id, { componentId: HIPAA_COMPONENT_ID });
    await findOrCreateCustomerByEmail(tenant.id, email);

    const action = await approvedAction(tenant.id, {
      actionType: 'send_email_reply',
      payload: {
        to: email,
        subject: 'Re: appointment',
        body: 'Looking forward to discussing your bipolar diagnosis at our session.',
      },
    });

    const sender = new StubEmailSender();
    await shipOutboundActions({ emailSender: sender, telephony: new MemoryTelephony() });

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('failed');
    expect(stored.rationale).toMatchObject({
      failure_reason: expect.stringMatching(/hipaa.*PHI/i),
    });
    expect(sender.sends).toHaveLength(0);
  });

  it('rejects send_email_reply with PHI in the subject (notification-preview leakage)', async () => {
    const tenant = await createTestTenant();
    const email = 'patient2@cust.example';
    await activateComponentForTenant(tenant.id, { componentId: HIPAA_COMPONENT_ID });
    await findOrCreateCustomerByEmail(tenant.id, email);

    const action = await approvedAction(tenant.id, {
      actionType: 'send_email_reply',
      payload: {
        to: email,
        // Subject contains PHI keyword — high-leakage surface (visible
        // in lock-screen previews, notification panels).
        subject: 'Re: your depression treatment',
        body: 'Looking forward to seeing you Tuesday.',
      },
    });

    const sender = new StubEmailSender();
    await shipOutboundActions({ emailSender: sender, telephony: new MemoryTelephony() });

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('failed');
  });

  it('allows clean (no-PHI) send_email_reply when active', async () => {
    const tenant = await createTestTenant();
    const email = 'patient3@cust.example';
    await activateComponentForTenant(tenant.id, { componentId: HIPAA_COMPONENT_ID });
    await findOrCreateCustomerByEmail(tenant.id, email);

    const action = await approvedAction(tenant.id, {
      actionType: 'send_email_reply',
      payload: {
        to: email,
        subject: 'Re: Tuesday appointment',
        body: 'Confirmed for Tuesday at 2pm. See you then.',
      },
    });

    const sender = new StubEmailSender();
    await shipOutboundActions({ emailSender: sender, telephony: new MemoryTelephony() });

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.shippedAt).toBeInstanceOf(Date);
    expect(sender.sends).toHaveLength(1);
  });
});

describe('HIPAA — inactive component is a no-op', () => {
  it('does not gate sends for tenants without HIPAA active', async () => {
    const tenant = await createTestTenant();
    const phone = '+15551240003';
    // HIPAA not activated.
    const customer = await findOrCreateCustomerByPhone(tenant.id, phone);
    await attachPhoneToCustomer(tenant.id, customer.customerId, phone);

    const action = await approvedAction(tenant.id, {
      actionType: 'send_sms_reply',
      payload: {
        to: phone,
        // This body would be rejected if HIPAA were active.
        body: 'Reminder: pick up your prescription Tuesday.',
      },
    });

    const telephony = new MemoryTelephony();
    await shipOutboundActions({ emailSender: new StubEmailSender(), telephony });

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    // No HIPAA gate — send proceeds. (TCPA also not activated for
    // this tenant; the reply ships under the implied-consent default.)
    expect(stored.shippedAt).toBeInstanceOf(Date);
    expect(telephony.sends).toHaveLength(1);
  });
});
