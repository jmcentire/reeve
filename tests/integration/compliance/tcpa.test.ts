// TCPA component end-to-end. Verifies:
//   - Component registry has the component
//   - Activation persists per-tenant
//   - Outbound SMS rejects when consent is revoked (TCPA active)
//   - Outbound SMS rejects marketing-class to unknown-consent phone
//   - Outbound SMS allowed when transactional + active thread
//   - Inbound STOP keyword auto-revokes consent
//   - Outbound SMS allowed when TCPA is NOT active (no gate)

import { afterAll, describe, expect, it } from 'vitest';
import type { OutboundSmsResult, Telephony } from '../../../src/adapters/telephony/interface.js';
import { getComplianceComponent } from '../../../src/compliance/registry.js';
import { TCPA_COMPONENT_ID } from '../../../src/compliance/tcpa.js';
import { ingestInboundSms } from '../../../src/jobs/inbound-sms.js';
import { shipOutboundActions } from '../../../src/jobs/outbound-action.js';
import {
  type Action,
  createAction,
  decideAction,
  getActionById,
} from '../../../src/persistence/actions.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import {
  attachPhoneToCustomer,
  findOrCreateCustomerByPhone,
  getPhoneConsent,
  recordPhoneConsent,
} from '../../../src/persistence/customer-phones.js';
import { createOperator } from '../../../src/persistence/operators.js';
import { activateComponentForTenant } from '../../../src/persistence/tenant-compliance.js';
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

class StubTelephony implements Telephony {
  readonly vendor = 'telnyx';
  sends: { to: string; body: string }[] = [];
  async sendSms(args: {
    tenantId: string;
    to: string;
    body: string;
  }): Promise<OutboundSmsResult> {
    this.sends.push({ to: args.to, body: args.body });
    return { externalId: `stub-sms-${this.sends.length}` };
  }
  async provisionNumber(): Promise<never> {
    throw new Error('not used in tests');
  }
}

class NullEmailSender {
  readonly vendor = 'google';
  // biome-ignore lint/suspicious/noExplicitAny: stub typing minimum
  async send(_args: unknown): Promise<any> {
    throw new Error('email sender not used in TCPA tests');
  }
}

async function approvedSmsAction(
  tenantId: ReturnType<typeof createTestTenant> extends Promise<{ id: infer I }> ? I : never,
  args: {
    payload: Record<string, unknown>;
    payloadFinal?: Record<string, unknown>;
  },
): Promise<Action> {
  const operator = await createOperator(tenantId as never, {
    email: `op-${Math.random().toString(36).slice(2, 8)}@example.com`,
    displayName: 'Op',
  });
  const action = await createAction(tenantId as never, {
    proposedBy: 'receptionist',
    actionType: 'send_sms_reply',
    reviewClass: 'standard',
    confidence: 0.85,
    payload: args.payload,
  });
  await decideAction(tenantId as never, action.id, {
    disposition: args.payloadFinal ? 'edited' : 'approved',
    operatorId: operator.id,
    ...(args.payloadFinal ? { payloadFinal: args.payloadFinal } : {}),
  });
  return mustBeDefined(await getActionById(tenantId as never, action.id));
}

describe('TCPA component registry', () => {
  it('is registered with the canonical id, version, and onboarding layer', () => {
    const spec = mustBeDefined(getComplianceComponent(TCPA_COMPONENT_ID));
    expect(spec.id).toBe('tcpa');
    expect(spec.layers).toContain('capability');
    expect(spec.layers).toContain('onboarding');
    expect(spec.detectionQuestions.length).toBeGreaterThan(0);
  });
});

describe('TCPA — outbound enforcement when active', () => {
  it('rejects send_sms_reply when consent is revoked', async () => {
    const tenant = await createTestTenant();
    const phone = '+15551230001';

    // Setup: TCPA active for this tenant; phone is on file with
    // consent revoked.
    await activateComponentForTenant(tenant.id, { componentId: TCPA_COMPONENT_ID });
    const customer = await findOrCreateCustomerByPhone(tenant.id, phone);
    await attachPhoneToCustomer(tenant.id, customer.customerId, phone);
    await recordPhoneConsent(tenant.id, {
      phoneE164: phone,
      state: 'revoked',
      source: 'stop_keyword',
    });

    const action = await approvedSmsAction(tenant.id, {
      payload: { to: phone, body: 'A reply they did not consent to receive.' },
    });

    const telephony = new StubTelephony();
    await shipOutboundActions({
      emailSender: new NullEmailSender() as never,
      telephony,
    });

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('failed');
    expect(stored.rationale).toMatchObject({
      failure_reason: expect.stringMatching(/tcpa.*revoked/i),
    });
    expect(telephony.sends).toHaveLength(0);
  });

  it('rejects marketing-class send_sms_reply when consent is unknown', async () => {
    const tenant = await createTestTenant();
    const phone = '+15551230002';
    await activateComponentForTenant(tenant.id, { componentId: TCPA_COMPONENT_ID });
    const customer = await findOrCreateCustomerByPhone(tenant.id, phone);
    await attachPhoneToCustomer(tenant.id, customer.customerId, phone);

    const action = await approvedSmsAction(tenant.id, {
      payload: {
        to: phone,
        body: "Don't miss our spring promotion!",
        messageClass: 'marketing',
      },
    });

    const telephony = new StubTelephony();
    await shipOutboundActions({
      emailSender: new NullEmailSender() as never,
      telephony,
    });

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('failed');
    expect(stored.rationale).toMatchObject({
      failure_reason: expect.stringMatching(/marketing.*consent/i),
    });
  });

  it('allows transactional send_sms_reply when consent is unknown (active thread implied consent)', async () => {
    const tenant = await createTestTenant();
    const phone = '+15551230003';
    await activateComponentForTenant(tenant.id, { componentId: TCPA_COMPONENT_ID });
    const customer = await findOrCreateCustomerByPhone(tenant.id, phone);
    await attachPhoneToCustomer(tenant.id, customer.customerId, phone);

    const action = await approvedSmsAction(tenant.id, {
      payload: { to: phone, body: 'Tuesday at 2pm works — see you then.' },
      // No messageClass — defaults to transactional.
    });

    const telephony = new StubTelephony();
    await shipOutboundActions({
      emailSender: new NullEmailSender() as never,
      telephony,
    });

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.shippedAt).toBeInstanceOf(Date);
    expect(telephony.sends).toHaveLength(1);
    expect(telephony.sends[0]?.to).toBe(phone);
  });

  it('allows marketing send_sms_reply when consent is granted', async () => {
    const tenant = await createTestTenant();
    const phone = '+15551230004';
    await activateComponentForTenant(tenant.id, { componentId: TCPA_COMPONENT_ID });
    const customer = await findOrCreateCustomerByPhone(tenant.id, phone);
    await attachPhoneToCustomer(tenant.id, customer.customerId, phone);
    await recordPhoneConsent(tenant.id, {
      phoneE164: phone,
      state: 'granted',
      source: 'explicit_optin',
    });

    const action = await approvedSmsAction(tenant.id, {
      payload: {
        to: phone,
        body: 'Spring tune-up special — 20% off this month.',
        messageClass: 'marketing',
      },
    });

    const telephony = new StubTelephony();
    await shipOutboundActions({
      emailSender: new NullEmailSender() as never,
      telephony,
    });

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.shippedAt).toBeInstanceOf(Date);
    expect(telephony.sends).toHaveLength(1);
  });
});

describe('TCPA — inactive component is a no-op', () => {
  it('does not gate sends for tenants without TCPA active', async () => {
    const tenant = await createTestTenant();
    const phone = '+15551230005';
    // TCPA NOT activated for this tenant.
    const customer = await findOrCreateCustomerByPhone(tenant.id, phone);
    await attachPhoneToCustomer(tenant.id, customer.customerId, phone);
    // Even with revoked consent, a tenant that hasn't enabled TCPA
    // is not gated — the operator hasn't asked reeve to enforce.
    await recordPhoneConsent(tenant.id, {
      phoneE164: phone,
      state: 'revoked',
      source: 'operator_recorded',
    });

    const action = await approvedSmsAction(tenant.id, {
      payload: { to: phone, body: 'reply' },
    });

    const telephony = new StubTelephony();
    await shipOutboundActions({
      emailSender: new NullEmailSender() as never,
      telephony,
    });

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    // No TCPA gate: send proceeds regardless of consent state.
    expect(stored.shippedAt).toBeInstanceOf(Date);
    expect(telephony.sends).toHaveLength(1);
  });
});

describe('TCPA — inbound STOP keyword auto-revokes consent', () => {
  const baseInbound = (fromNumber: string, body: string) => ({
    fromNumber,
    toNumber: '+15555550000',
    body,
    receivedAt: new Date(),
    externalId: `ext-${Math.random().toString(36).slice(2, 10)}`,
  });

  it('STOP message updates consent_state to revoked', async () => {
    const tenant = await createTestTenant();
    const phone = '+15551230006';
    // Customer already on file; consent unknown initially.
    const customer = await findOrCreateCustomerByPhone(tenant.id, phone);
    await attachPhoneToCustomer(tenant.id, customer.customerId, phone);

    await ingestInboundSms({
      tenantId: tenant.id,
      vendor: 'telnyx',
      message: baseInbound(phone, 'STOP'),
    });

    const consent = await getPhoneConsent(tenant.id, phone);
    expect(consent?.consentState).toBe('revoked');
    expect(consent?.consentSource).toBe('stop_keyword');
  });

  it('runs even when TCPA component is not active for the tenant', async () => {
    // Industry-standard signal: revoke whenever the customer asks,
    // regardless of whether the operator has formally enabled TCPA.
    const tenant = await createTestTenant();
    const phone = '+15551230007';
    const customer = await findOrCreateCustomerByPhone(tenant.id, phone);
    await attachPhoneToCustomer(tenant.id, customer.customerId, phone);

    await ingestInboundSms({
      tenantId: tenant.id,
      vendor: 'telnyx',
      message: baseInbound(phone, 'unsubscribe'),
    });

    const consent = await getPhoneConsent(tenant.id, phone);
    expect(consent?.consentState).toBe('revoked');
  });

  it('START message after STOP re-grants consent', async () => {
    const tenant = await createTestTenant();
    const phone = '+15551230008';
    const customer = await findOrCreateCustomerByPhone(tenant.id, phone);
    await attachPhoneToCustomer(tenant.id, customer.customerId, phone);
    await recordPhoneConsent(tenant.id, {
      phoneE164: phone,
      state: 'revoked',
      source: 'stop_keyword',
    });

    await ingestInboundSms({
      tenantId: tenant.id,
      vendor: 'telnyx',
      message: baseInbound(phone, 'START'),
    });

    const consent = await getPhoneConsent(tenant.id, phone);
    expect(consent?.consentState).toBe('granted');
    expect(consent?.consentSource).toBe('explicit_optin');
  });

  it('regular non-keyword inbound does not flip consent state', async () => {
    const tenant = await createTestTenant();
    const phone = '+15551230009';
    const customer = await findOrCreateCustomerByPhone(tenant.id, phone);
    await attachPhoneToCustomer(tenant.id, customer.customerId, phone);

    await ingestInboundSms({
      tenantId: tenant.id,
      vendor: 'telnyx',
      message: baseInbound(phone, 'Hi, can I get a quote for a water heater?'),
    });

    const consent = await getPhoneConsent(tenant.id, phone);
    expect(consent?.consentState).toBe('unknown');
  });
});
