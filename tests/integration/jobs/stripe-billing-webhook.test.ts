// PLATFORM subscription-billing webhook processor — integration tests against
// real Postgres. The processor receives already-verified Stripe events from
// the web route and owns the atomic dedup + billing_state transition.

import { afterAll, describe, expect, it } from 'vitest';
import type { TenantId } from '../../../src/domain/types.js';
import {
  STRIPE_WEBHOOK_ACTOR,
  processStripeBillingWebhookEvent,
} from '../../../src/jobs/process-stripe-billing-webhook.js';
import {
  effectiveExternalAuthorityForTenant,
  setBillingState,
  setProvisioningState,
} from '../../../src/jobs/provisioning-service.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import {
  applyStripeSubscriptionWebhook,
  getPlatformSubscriptionForTenant,
  stripeEventSeen,
  upsertPlatformCustomer,
} from '../../../src/persistence/platform-billing.js';
import { getTenantById } from '../../../src/persistence/tenants.js';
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

function subscriptionEvent(args: {
  eventId: string;
  type?: string;
  subId: string;
  customerId: string;
  status: string;
  priceId?: string | null;
}) {
  return {
    id: args.eventId,
    type: args.type ?? 'customer.subscription.updated',
    subscription: {
      id: args.subId,
      customerId: args.customerId,
      status: args.status,
      priceId: args.priceId ?? 'price_test',
    },
  };
}

async function seedTenantWithStripeCustomer(customerId: string): Promise<TenantId> {
  const tenant = await createTestTenant('billing');
  await upsertPlatformCustomer({ tenantId: tenant.id, stripeCustomerId: customerId });
  return tenant.id;
}

describe('processStripeBillingWebhookEvent', () => {
  it('maps past_due -> past_due and records the latest Stripe subscription state', async () => {
    const customerId = 'cus_pastdue_1';
    const tenantId = await seedTenantWithStripeCustomer(customerId);

    const result = await processStripeBillingWebhookEvent(
      subscriptionEvent({
        eventId: 'evt_pastdue_1',
        subId: 'sub_1',
        customerId,
        status: 'past_due',
      }),
    );

    expect(result).toMatchObject({ kind: 'applied' });
    expect((await getTenantById(tenantId))?.billingState).toBe('past_due');
    const sub = await getPlatformSubscriptionForTenant(tenantId);
    expect(sub?.stripeSubscriptionId).toBe('sub_1');
    expect(sub?.lastStripeStatus).toBe('past_due');
  });

  it('dedups the same Stripe event id even if a later out-of-band state changes', async () => {
    const customerId = 'cus_idem_1';
    const tenantId = await seedTenantWithStripeCustomer(customerId);
    const event = subscriptionEvent({
      eventId: 'evt_idem',
      subId: 'sub_i',
      customerId,
      status: 'past_due',
    });

    expect((await processStripeBillingWebhookEvent(event)).kind).toBe('applied');
    expect(await stripeEventSeen('evt_idem')).toBe(true);
    expect((await getTenantById(tenantId))?.billingState).toBe('past_due');

    await setBillingState({
      actor: { kind: 'platform_admin', id: 'setup' },
      tenantId,
      billingState: 'active',
    });

    expect((await processStripeBillingWebhookEvent(event)).kind).toBe('duplicate');
    expect((await getTenantById(tenantId))?.billingState).toBe('active');
  });

  it('records but does not apply an event for an unmapped Stripe customer', async () => {
    const result = await processStripeBillingWebhookEvent(
      subscriptionEvent({
        eventId: 'evt_unmapped',
        subId: 'sub_u',
        customerId: 'cus_never_provisioned',
        status: 'past_due',
      }),
    );
    expect(result.kind).toBe('unmapped');
    expect(await stripeEventSeen('evt_unmapped')).toBe(true);
  });

  it('records verified non-subscription events without changing entitlement', async () => {
    const result = await processStripeBillingWebhookEvent({
      id: 'evt_invoice_paid',
      type: 'invoice.paid',
      subscription: null,
    });
    expect(result.kind).toBe('ignored');
    expect(await stripeEventSeen('evt_invoice_paid')).toBe(true);
  });

  it('rolls back the ledger claim when the mapped transition cannot commit', async () => {
    const missingTenantId = '00000000-0000-0000-0000-000000000099' as TenantId;

    await expect(
      applyStripeSubscriptionWebhook({
        tenantId: missingTenantId,
        stripeEventId: 'evt_rollback',
        eventType: 'customer.subscription.updated',
        stripeSubscriptionId: 'sub_rollback',
        stripePriceId: 'price_test',
        stripeStatus: 'past_due',
        billingState: 'past_due',
        meta: {
          actor: STRIPE_WEBHOOK_ACTOR.id,
          reason: 'rollback test',
        },
      }),
    ).rejects.toThrow(/tenant .* not found/i);

    expect(await stripeEventSeen('evt_rollback')).toBe(false);
  });
});

describe('effective_external_authority gate vs billing_state', () => {
  it('none / past_due / canceled block external authority; active allows', async () => {
    const tenant = await createTestTenant('gate');
    const platform = { kind: 'platform_admin', id: 'gate-test' } as const;

    for (const blocked of ['none', 'past_due', 'canceled'] as const) {
      await setBillingState({ actor: platform, tenantId: tenant.id, billingState: blocked });
      const decision = await effectiveExternalAuthorityForTenant(tenant.id);
      expect(decision.allowed, `billing_state=${blocked} should block`).toBe(false);
      expect(decision.reason).toBe('billing_blocked');
    }

    await setBillingState({ actor: platform, tenantId: tenant.id, billingState: 'active' });
    const allowed = await effectiveExternalAuthorityForTenant(tenant.id);
    expect(allowed.allowed).toBe(true);
  });

  it('a billing-active tenant that is NOT provisioning-ready is still blocked', async () => {
    const tenant = await createTestTenant('gate2');
    const platform = { kind: 'platform_admin', id: 'gate-test-2' } as const;
    await setBillingState({ actor: platform, tenantId: tenant.id, billingState: 'active' });
    await setProvisioningState({
      actor: platform,
      tenantId: tenant.id,
      provisioningState: 'unprovisioned',
    });
    const decision = await effectiveExternalAuthorityForTenant(tenant.id);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe('not_provisioned');
  });
});
