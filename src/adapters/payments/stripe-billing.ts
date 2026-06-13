// PLATFORM subscription-billing adapter. Wraps the Stripe SDK for the ONE
// platform Stripe account that bills tenants for the Reeve SaaS subscription.
//
// SEPARATE from stripe-connect.ts (Stripe Connect Express — per-tenant
// merchant-of-record rails, signet-scoped keys). This adapter uses the
// PLATFORM secret key (STRIPE_REEVE_SECRET_KEY) directly; there is exactly one
// platform Stripe account, so the key comes from platform env, NOT per-tenant
// signet.
//
// Testability: like stripe-imports.ts, we expose a minimal StripeBillingFacade
// over the SDK surface we use (customers.create, subscriptions.create,
// webhooks.constructEvent). The Stripe SDK is too large to mock cleanly via
// fetch interception, so the contract test implements the facade directly —
// no live keys, no network. Production builds the default facade from the SDK.
//
// depcruise: adapters/ import ONLY domain/ + external SDKs. This file imports
// the Stripe SDK + domain/ (for the verified-event reduction types). No
// persistence, no jobs, no web.

import Stripe from 'stripe';
import type {
  ConstructEventResult,
  CreatePlatformSubscriptionArgs,
  EnsurePlatformCustomerArgs,
  PlatformBilling,
  PlatformCustomerSummary,
  PlatformSubscriptionSummary,
  VerifiedStripeEvent,
} from './stripe-billing-interface.js';

const SDK_API_VERSION: Stripe.LatestApiVersion = '2025-02-24.acacia';

// Minimal facade over the Stripe SDK surface this adapter uses. Tests
// implement this directly without instantiating Stripe or hitting the network.
export interface StripeBillingFacade {
  customersCreate(
    params: Stripe.CustomerCreateParams,
    options: Stripe.RequestOptions,
  ): Promise<Stripe.Customer>;
  subscriptionsCreate(
    params: Stripe.SubscriptionCreateParams,
    options: Stripe.RequestOptions,
  ): Promise<Stripe.Subscription>;
  // Throws Stripe.errors.StripeSignatureVerificationError on a bad signature.
  webhooksConstructEvent(payload: string, signatureHeader: string, secret: string): Stripe.Event;
}

export interface StripeBillingAdapterConfig {
  // The PLATFORM Stripe secret key (sk_live_* / sk_test_*). One account.
  readonly secretKey: string;
  // The platform billing webhook-signing secret (whsec_*). When null/empty,
  // constructEvent FAIL-CLOSES (invalid_signature) — no event is ever applied
  // without a verified signature.
  readonly webhookSecret: string | null;
  // Test override: replace the SDK-backed facade.
  readonly facadeOverride?: StripeBillingFacade;
}

export class StripeBillingAdapter implements PlatformBilling {
  private readonly facade: StripeBillingFacade;
  private readonly webhookSecret: string | null;

  constructor(config: StripeBillingAdapterConfig) {
    this.facade = config.facadeOverride ?? buildDefaultFacade(config.secretKey);
    this.webhookSecret =
      config.webhookSecret && config.webhookSecret.length > 0 ? config.webhookSecret : null;
  }

  async ensureCustomer(args: EnsurePlatformCustomerArgs): Promise<PlatformCustomerSummary> {
    // F-007: the idempotencyKey is passed as a Stripe RequestOptions so a
    // retried create returns the original customer instead of a second one.
    const params: Stripe.CustomerCreateParams = {
      email: args.email,
      metadata: { tenant_id: args.tenantId },
    };
    if (args.name !== undefined) params.name = args.name;
    const customer = await this.facade.customersCreate(params, {
      idempotencyKey: args.idempotencyKey,
    });
    return { id: customer.id, email: customer.email ?? null };
  }

  async createSubscription(
    args: CreatePlatformSubscriptionArgs,
  ): Promise<PlatformSubscriptionSummary> {
    const params: Stripe.SubscriptionCreateParams = {
      customer: args.customerId,
      items: [{ price: args.priceId }],
      metadata: { tenant_id: args.tenantId },
    };
    if (args.trialDays !== undefined && args.trialDays > 0) {
      params.trial_period_days = args.trialDays;
    }
    // F-007: deterministic idempotency key so a retried subscription create
    // returns the original subscription rather than billing for a second one.
    const subscription = await this.facade.subscriptionsCreate(params, {
      idempotencyKey: args.idempotencyKey,
    });
    return reduceSubscription(subscription);
  }

  constructEvent(args: {
    readonly payload: string;
    readonly signatureHeader: string;
  }): ConstructEventResult {
    // FAIL-CLOSED: no secret configured -> never apply.
    if (!this.webhookSecret) {
      return { kind: 'invalid_signature', reason: 'platform webhook secret not configured' };
    }
    let event: Stripe.Event;
    try {
      event = this.facade.webhooksConstructEvent(
        args.payload,
        args.signatureHeader,
        this.webhookSecret,
      );
    } catch (err) {
      return {
        kind: 'invalid_signature',
        reason: err instanceof Error ? err.message : String(err),
      };
    }
    return reduceEvent(event);
  }
}

// ─── Pure reductions (no SDK calls) ────────────────────────────────────────

function reduceSubscription(sub: Stripe.Subscription): PlatformSubscriptionSummary {
  const firstItem = sub.items?.data?.[0];
  const customerId = typeof sub.customer === 'string' ? sub.customer : (sub.customer?.id ?? '');
  return {
    id: sub.id,
    customerId,
    priceId: firstItem?.price?.id ?? null,
    status: sub.status,
  };
}

function reduceEvent(event: Stripe.Event): ConstructEventResult {
  if (typeof event.id !== 'string' || typeof event.type !== 'string') {
    return { kind: 'malformed', reason: 'event missing id or type' };
  }
  const obj = event.data?.object as unknown as Record<string, unknown> | undefined;
  // A subscription event's data.object is a Subscription (object === 'subscription').
  let subscription: VerifiedStripeEvent['subscription'] = null;
  if (obj && obj.object === 'subscription') {
    const id = obj.id;
    const status = obj.status;
    const customer = obj.customer;
    const customerId = typeof customer === 'string' ? customer : undefined;
    if (typeof id !== 'string' || typeof status !== 'string' || customerId === undefined) {
      return { kind: 'malformed', reason: 'subscription object missing id/status/customer' };
    }
    subscription = {
      id,
      customerId,
      status,
      priceId: extractPriceId(obj),
    };
  }
  return { kind: 'verified', event: { id: event.id, type: event.type, subscription } };
}

// Pull the first item's price id out of a raw subscription object's
// items.data[0].price.id, tolerating Stripe's nested shape without the SDK
// types (the webhook payload is plain JSON after constructEvent).
function extractPriceId(obj: Record<string, unknown>): string | null {
  const items = obj.items as { data?: unknown } | undefined;
  const data = Array.isArray(items?.data) ? items.data : [];
  const first = data[0] as { price?: { id?: unknown } } | undefined;
  const id = first?.price?.id;
  return typeof id === 'string' ? id : null;
}

function buildDefaultFacade(secretKey: string): StripeBillingFacade {
  const client = new Stripe(secretKey, { apiVersion: SDK_API_VERSION });
  return {
    customersCreate: (params, options) => client.customers.create(params, options),
    subscriptionsCreate: (params, options) => client.subscriptions.create(params, options),
    webhooksConstructEvent: (payload, sig, secret) =>
      client.webhooks.constructEvent(payload, sig, secret),
  };
}

// Deterministic idempotency keys (F-007). Derived from the tenant id so a
// retried create — crash before the local commit, drain re-run — returns the
// ORIGINAL Stripe object rather than minting a second.
export function platformCustomerIdempotencyKey(tenantId: string): string {
  return `platform-billing:customer:${tenantId}`;
}

export function platformSubscriptionIdempotencyKey(tenantId: string, priceId: string): string {
  return `platform-billing:subscription:${tenantId}:${priceId}`;
}
