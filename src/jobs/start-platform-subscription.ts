// Start a tenant's PLATFORM subscription: create (idempotently) the platform
// Stripe customer + a subscription on the configured price, and record the
// tenant <-> Stripe mapping. The verified Stripe webhook (drain-stripe-billing-
// webhooks.ts) then drives billing_state — this function does NOT set
// billing_state itself (that is webhook-authority, admin-only). It only
// establishes the Stripe objects + the local mapping so a later webhook can be
// resolved back to this tenant.
//
// Called by the onboarding billing step (web/). The web layer cannot import
// adapters/ (depcruise), so this jobs-layer orchestrator owns the adapter
// wiring and the web layer calls it.
//
// TEST-MODE SAFE: with a sk_test_* key + a test price id this creates a
// test-mode subscription (no live charge). With no platform price configured
// it returns { kind:'not_configured' } so the onboarding step stays in its
// safe stub rather than erroring — LIVE Stripe-sandbox validation is a
// deferred founder step.
//
// Idempotent: re-running for the same tenant reuses the Stripe customer (F-007
// deterministic idempotency key) and skips subscription creation when one is
// already recorded.

import type { PlatformBilling } from '../adapters/payments/stripe-billing-interface.js';
import {
  StripeBillingAdapter,
  platformCustomerIdempotencyKey,
  platformSubscriptionIdempotencyKey,
} from '../adapters/payments/stripe-billing.js';
import { loadEnv } from '../config/env.js';
import type { TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import {
  getPlatformSubscriptionForTenant,
  recordPlatformSubscription,
  upsertPlatformCustomer,
} from '../persistence/platform-billing.js';

export type StartPlatformSubscriptionResult =
  | {
      readonly kind: 'created';
      readonly stripeCustomerId: string;
      readonly stripeSubscriptionId: string;
      readonly status: string;
    }
  | {
      readonly kind: 'already_subscribed';
      readonly stripeCustomerId: string;
      readonly stripeSubscriptionId: string;
    }
  // Platform price not configured (dev/test, no STRIPE_PLATFORM_PRICE_ID, or
  // no platform secret key): the billing step stays in its safe stub.
  | { readonly kind: 'not_configured'; readonly reason: string };

export interface StartPlatformSubscriptionArgs {
  readonly tenantId: TenantId;
  readonly ownerEmail: string;
  readonly tenantName?: string;
  // Injectable for tests; defaults to the SDK-backed adapter built from env.
  readonly billing?: PlatformBilling;
  // Injectable for tests; defaults to env config.
  readonly priceId?: string;
  readonly trialDays?: number;
}

export async function startPlatformSubscription(
  args: StartPlatformSubscriptionArgs,
): Promise<StartPlatformSubscriptionResult> {
  const env = loadEnv();
  const priceId = args.priceId ?? env.STRIPE_PLATFORM_PRICE_ID;
  const secretKey = env.STRIPE_REEVE_SECRET_KEY;

  // Safe stub: without a configured price + platform key we do not attempt a
  // Stripe call. The onboarding step explains billing is coming and the tenant
  // stays pending. NOTE (deferred): stub-hardening of billing_state defaults
  // is tracked separately; this slice does not change the column default.
  if (!priceId || (!secretKey && args.billing === undefined)) {
    return {
      kind: 'not_configured',
      reason: !priceId ? 'STRIPE_PLATFORM_PRICE_ID unset' : 'STRIPE_REEVE_SECRET_KEY unset',
    };
  }

  // Idempotency: if a subscription is already recorded for this tenant, reuse.
  const existing = await getPlatformSubscriptionForTenant(args.tenantId);
  if (existing?.stripeSubscriptionId) {
    return {
      kind: 'already_subscribed',
      stripeCustomerId: existing.stripeCustomerId,
      stripeSubscriptionId: existing.stripeSubscriptionId,
    };
  }

  const billing =
    args.billing ??
    new StripeBillingAdapter({
      secretKey: secretKey ?? '',
      webhookSecret: env.STRIPE_PLATFORM_WEBHOOK_SECRET ?? null,
    });

  // 1. Ensure the platform customer (F-007 deterministic idempotency key).
  const customer = await billing.ensureCustomer({
    tenantId: args.tenantId,
    email: args.ownerEmail,
    ...(args.tenantName !== undefined ? { name: args.tenantName } : {}),
    idempotencyKey: platformCustomerIdempotencyKey(args.tenantId),
  });
  await upsertPlatformCustomer({ tenantId: args.tenantId, stripeCustomerId: customer.id });

  // 2. Create the subscription (F-007 deterministic idempotency key).
  const trialDays = args.trialDays ?? env.STRIPE_PLATFORM_TRIAL_DAYS;
  const subscription = await billing.createSubscription({
    customerId: customer.id,
    priceId,
    trialDays,
    tenantId: args.tenantId,
    idempotencyKey: platformSubscriptionIdempotencyKey(args.tenantId, priceId),
  });
  await recordPlatformSubscription({
    tenantId: args.tenantId,
    stripeSubscriptionId: subscription.id,
    stripePriceId: subscription.priceId,
    status: subscription.status,
  });

  logger.info(
    {
      tenantId: args.tenantId,
      stripeCustomerId: customer.id,
      stripeSubscriptionId: subscription.id,
      status: subscription.status,
    },
    'platform subscription created; webhook will drive billing_state',
  );

  return {
    kind: 'created',
    stripeCustomerId: customer.id,
    stripeSubscriptionId: subscription.id,
    status: subscription.status,
  };
}
