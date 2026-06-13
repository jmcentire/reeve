// PLATFORM subscription-billing persistence — integration tests against a real
// Postgres (NEVER mock the DB). Covers the tenant<->Stripe mapping
// (tenant-scoped, RLS), the BYPASSRLS tenant resolver the webhook drain uses,
// and the platform-wide dedup ledger (claimStripeEvent ON CONFLICT DO NOTHING).

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import {
  claimStripeEvent,
  getPlatformSubscriptionForTenant,
  recordPlatformSubscription,
  resolveTenantFromStripeIds,
  stripeEventSeen,
  upsertPlatformCustomer,
} from '../../../src/persistence/platform-billing.js';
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

describe('platform_billing_subscriptions mapping', () => {
  it('upserts a customer, records a subscription, and reads it back', async () => {
    const tenant = await createTestTenant('pb');
    await upsertPlatformCustomer({ tenantId: tenant.id, stripeCustomerId: 'cus_abc' });
    await recordPlatformSubscription({
      tenantId: tenant.id,
      stripeSubscriptionId: 'sub_abc',
      stripePriceId: 'price_abc',
      status: 'trialing',
    });

    const row = await getPlatformSubscriptionForTenant(tenant.id);
    expect(row).not.toBeNull();
    expect(row?.stripeCustomerId).toBe('cus_abc');
    expect(row?.stripeSubscriptionId).toBe('sub_abc');
    expect(row?.stripePriceId).toBe('price_abc');
    expect(row?.lastStripeStatus).toBe('trialing');
  });

  it('upsert is idempotent on tenant_id (re-running updates, not duplicates)', async () => {
    const tenant = await createTestTenant('pb2');
    await upsertPlatformCustomer({ tenantId: tenant.id, stripeCustomerId: 'cus_v1' });
    await upsertPlatformCustomer({ tenantId: tenant.id, stripeCustomerId: 'cus_v2' });
    const row = await getPlatformSubscriptionForTenant(tenant.id);
    expect(row?.stripeCustomerId).toBe('cus_v2');
  });

  it('resolves tenant_id from a Stripe customer id (BYPASSRLS, pre-context)', async () => {
    const tenant = await createTestTenant('pb3');
    await upsertPlatformCustomer({ tenantId: tenant.id, stripeCustomerId: 'cus_resolve' });
    const resolved = await resolveTenantFromStripeIds({
      stripeCustomerId: 'cus_resolve',
      stripeSubscriptionId: null,
    });
    expect(resolved).toBe(tenant.id);
  });

  it('resolves tenant_id from a Stripe subscription id', async () => {
    const tenant = await createTestTenant('pb4');
    await upsertPlatformCustomer({ tenantId: tenant.id, stripeCustomerId: 'cus_subres' });
    await recordPlatformSubscription({
      tenantId: tenant.id,
      stripeSubscriptionId: 'sub_subres',
      stripePriceId: null,
      status: 'active',
    });
    const resolved = await resolveTenantFromStripeIds({
      stripeCustomerId: 'cus_nomatch',
      stripeSubscriptionId: 'sub_subres',
    });
    expect(resolved).toBe(tenant.id);
  });

  it('returns null when no Stripe id maps to a tenant', async () => {
    const resolved = await resolveTenantFromStripeIds({
      stripeCustomerId: 'cus_does_not_exist',
      stripeSubscriptionId: null,
    });
    expect(resolved).toBeNull();
  });
});

describe('stripe_webhook_events dedup ledger', () => {
  it('claimStripeEvent returns true on first insert, false on a re-claim', async () => {
    const eventId = `evt_${Math.random().toString(36).slice(2)}`;
    const first = await claimStripeEvent({
      stripeEventId: eventId,
      eventType: 'customer.subscription.updated',
      heraldMessageId: 'msg_1',
      stripeObjectId: 'sub_1',
    });
    expect(first).toBe(true);
    expect(await stripeEventSeen(eventId)).toBe(true);

    const second = await claimStripeEvent({
      stripeEventId: eventId,
      eventType: 'customer.subscription.updated',
      heraldMessageId: 'msg_2',
      stripeObjectId: 'sub_1',
    });
    expect(second).toBe(false);
  });
});
