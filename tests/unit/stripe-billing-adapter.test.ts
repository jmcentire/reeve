// PLATFORM Stripe-Billing adapter contract test. No live keys, no network:
// the StripeBillingFacade is implemented directly (the SDK is too large to
// mock via fetch). Asserts the request shapes + the F-007 deterministic
// idempotency keys + the fail-closed webhook verification.

import type Stripe from 'stripe';
import { describe, expect, it } from 'vitest';
import {
  StripeBillingAdapter,
  type StripeBillingFacade,
  platformCustomerIdempotencyKey,
  platformSubscriptionIdempotencyKey,
} from '../../src/adapters/payments/stripe-billing.js';

interface CapturedCustomer {
  params: Stripe.CustomerCreateParams;
  options: Stripe.RequestOptions;
}
interface CapturedSubscription {
  params: Stripe.SubscriptionCreateParams;
  options: Stripe.RequestOptions;
}

function makeFacade(opts: {
  customers?: CapturedCustomer[];
  subscriptions?: CapturedSubscription[];
  constructEventImpl?: (payload: string, sig: string, secret: string) => Stripe.Event;
}): StripeBillingFacade {
  return {
    async customersCreate(params, options) {
      opts.customers?.push({ params, options });
      return { id: 'cus_test_123', email: params.email ?? null } as Stripe.Customer;
    },
    async subscriptionsCreate(params, options) {
      opts.subscriptions?.push({ params, options });
      const price =
        Array.isArray(params.items) && params.items[0]
          ? (params.items[0] as { price?: string }).price
          : undefined;
      return {
        id: 'sub_test_123',
        customer: params.customer,
        status: params.trial_period_days ? 'trialing' : 'active',
        items: { data: [{ price: { id: price } }] },
      } as unknown as Stripe.Subscription;
    },
    webhooksConstructEvent(payload, sig, secret) {
      if (opts.constructEventImpl) return opts.constructEventImpl(payload, sig, secret);
      throw new Error('not configured');
    },
  };
}

describe('StripeBillingAdapter.ensureCustomer', () => {
  it('creates a customer with tenant metadata and the F-007 idempotency key', async () => {
    const customers: CapturedCustomer[] = [];
    const adapter = new StripeBillingAdapter({
      secretKey: 'sk_test_unused',
      webhookSecret: null,
      facadeOverride: makeFacade({ customers }),
    });
    const tenantId = '11111111-1111-1111-1111-111111111111';

    const result = await adapter.ensureCustomer({
      tenantId,
      email: 'owner@example.com',
      name: 'Acme Plumbing',
      idempotencyKey: platformCustomerIdempotencyKey(tenantId),
    });

    expect(result).toEqual({ id: 'cus_test_123', email: 'owner@example.com' });
    expect(customers).toHaveLength(1);
    const call = customers[0];
    if (!call) throw new Error('no customer create captured');
    expect(call.params.email).toBe('owner@example.com');
    expect(call.params.name).toBe('Acme Plumbing');
    expect(call.params.metadata).toEqual({ tenant_id: tenantId });
    // Deterministic idempotency key derived from the tenant id (F-007).
    expect(call.options.idempotencyKey).toBe(`platform-billing:customer:${tenantId}`);
  });
});

describe('StripeBillingAdapter.createSubscription', () => {
  it('creates a subscription on the price with a deterministic idempotency key', async () => {
    const subscriptions: CapturedSubscription[] = [];
    const adapter = new StripeBillingAdapter({
      secretKey: 'sk_test_unused',
      webhookSecret: null,
      facadeOverride: makeFacade({ subscriptions }),
    });
    const tenantId = '22222222-2222-2222-2222-222222222222';
    const priceId = 'price_test_basic';

    const result = await adapter.createSubscription({
      customerId: 'cus_test_123',
      priceId,
      trialDays: 14,
      tenantId,
      idempotencyKey: platformSubscriptionIdempotencyKey(tenantId, priceId),
    });

    expect(result.id).toBe('sub_test_123');
    expect(result.customerId).toBe('cus_test_123');
    expect(result.priceId).toBe(priceId);
    expect(result.status).toBe('trialing');

    expect(subscriptions).toHaveLength(1);
    const call = subscriptions[0];
    if (!call) throw new Error('no subscription create captured');
    expect(call.params.customer).toBe('cus_test_123');
    expect(call.params.items).toEqual([{ price: priceId }]);
    expect(call.params.trial_period_days).toBe(14);
    expect(call.params.metadata).toEqual({ tenant_id: tenantId });
    // The CONTRACT: a deterministic idempotency key is passed so a retried
    // create returns the original subscription rather than billing twice.
    expect(call.options.idempotencyKey).toBe(
      `platform-billing:subscription:${tenantId}:${priceId}`,
    );
  });

  it('omits trial_period_days when trialDays is 0', async () => {
    const subscriptions: CapturedSubscription[] = [];
    const adapter = new StripeBillingAdapter({
      secretKey: 'sk_test_unused',
      webhookSecret: null,
      facadeOverride: makeFacade({ subscriptions }),
    });
    await adapter.createSubscription({
      customerId: 'cus_x',
      priceId: 'price_x',
      trialDays: 0,
      tenantId: 'tnt',
      idempotencyKey: 'k',
    });
    const call = subscriptions[0];
    if (!call) throw new Error('no subscription create captured');
    expect(call.params.trial_period_days).toBeUndefined();
  });
});

describe('StripeBillingAdapter.constructEvent (fail-closed verification)', () => {
  it('FAIL-CLOSED: returns invalid_signature when no webhook secret is configured', () => {
    const adapter = new StripeBillingAdapter({
      secretKey: 'sk_test_unused',
      webhookSecret: null,
      facadeOverride: makeFacade({}),
    });
    const result = adapter.constructEvent({ payload: '{}', signatureHeader: 'sig' });
    expect(result.kind).toBe('invalid_signature');
  });

  it('FAIL-CLOSED: returns invalid_signature when the SDK rejects the signature', () => {
    const adapter = new StripeBillingAdapter({
      secretKey: 'sk_test_unused',
      webhookSecret: 'whsec_test',
      facadeOverride: makeFacade({
        constructEventImpl: () => {
          throw new Error('No signatures found matching the expected signature');
        },
      }),
    });
    const result = adapter.constructEvent({ payload: '{}', signatureHeader: 'bad' });
    expect(result.kind).toBe('invalid_signature');
    if (result.kind === 'invalid_signature') {
      expect(result.reason).toMatch(/No signatures/);
    }
  });

  it('reduces a verified subscription event to id/type/subscription', () => {
    const adapter = new StripeBillingAdapter({
      secretKey: 'sk_test_unused',
      webhookSecret: 'whsec_test',
      facadeOverride: makeFacade({
        constructEventImpl: () =>
          ({
            id: 'evt_1',
            type: 'customer.subscription.updated',
            data: {
              object: {
                object: 'subscription',
                id: 'sub_42',
                status: 'past_due',
                customer: 'cus_42',
                items: { data: [{ price: { id: 'price_42' } }] },
              },
            },
          }) as unknown as Stripe.Event,
      }),
    });
    const result = adapter.constructEvent({ payload: '{}', signatureHeader: 'sig' });
    expect(result.kind).toBe('verified');
    if (result.kind !== 'verified') throw new Error('expected verified');
    expect(result.event.id).toBe('evt_1');
    expect(result.event.type).toBe('customer.subscription.updated');
    expect(result.event.subscription).toEqual({
      id: 'sub_42',
      customerId: 'cus_42',
      status: 'past_due',
      priceId: 'price_42',
    });
  });

  it('returns malformed when the subscription object is missing required fields', () => {
    const adapter = new StripeBillingAdapter({
      secretKey: 'sk_test_unused',
      webhookSecret: 'whsec_test',
      facadeOverride: makeFacade({
        constructEventImpl: () =>
          ({
            id: 'evt_2',
            type: 'customer.subscription.updated',
            data: { object: { object: 'subscription', id: 'sub_x' } },
          }) as unknown as Stripe.Event,
      }),
    });
    const result = adapter.constructEvent({ payload: '{}', signatureHeader: 'sig' });
    expect(result.kind).toBe('malformed');
  });

  it('verifies a non-subscription event with subscription = null', () => {
    const adapter = new StripeBillingAdapter({
      secretKey: 'sk_test_unused',
      webhookSecret: 'whsec_test',
      facadeOverride: makeFacade({
        constructEventImpl: () =>
          ({
            id: 'evt_3',
            type: 'invoice.paid',
            data: { object: { object: 'invoice', id: 'in_1' } },
          }) as unknown as Stripe.Event,
      }),
    });
    const result = adapter.constructEvent({ payload: '{}', signatureHeader: 'sig' });
    expect(result.kind).toBe('verified');
    if (result.kind !== 'verified') throw new Error('expected verified');
    expect(result.event.subscription).toBeNull();
  });
});
