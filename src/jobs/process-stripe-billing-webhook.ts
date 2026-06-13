// Apply one VERIFIED Stripe platform-billing webhook event.
//
// The web route owns HTTP concerns (raw body, signature header, status code).
// This job owns the domain workflow after verification:
//   1. ignore non-subscription events without changing entitlement,
//   2. map Stripe subscription.status -> Reeve billing_state fail-closed,
//   3. resolve tenant from the Stripe customer/subscription ids,
//   4. atomically commit event dedup + billing_state transition + audit
//      receipt + subscription-row update.
//
// The atomic mapped path is the important part: a transient failure rolls
// back the event ledger and tenant mutation together, so Stripe retries can
// safely re-apply instead of being dropped by a premature dedup claim.

import type { VerifiedStripeEvent } from '../adapters/payments/stripe-billing-interface.js';
import {
  billingStateForStripeStatus,
  isSubscriptionEventType,
} from '../domain/stripe-billing-events.js';
import type { LifecycleActor } from '../domain/tenant-lifecycle.js';
import { logger } from '../observability/logger.js';
import {
  applyStripeSubscriptionWebhook,
  recordStripeEvent,
  resolveTenantFromStripeIds,
} from '../persistence/platform-billing.js';

// Stable PLATFORM actor for webhook-driven billing transitions. The verified
// Stripe signature is the authority; this actor makes the audit trail clear.
export const STRIPE_WEBHOOK_ACTOR: LifecycleActor = {
  kind: 'platform_admin',
  id: 'system:stripe-webhook',
};

export type ProcessStripeBillingWebhookResult =
  | { readonly kind: 'applied'; readonly changed: boolean }
  | { readonly kind: 'duplicate' }
  | { readonly kind: 'ignored' }
  | { readonly kind: 'unmapped' };

export async function processStripeBillingWebhookEvent(
  event: VerifiedStripeEvent,
): Promise<ProcessStripeBillingWebhookResult> {
  if (!isSubscriptionEventType(event.type) || !event.subscription) {
    const recorded = await recordStripeEvent({
      stripeEventId: event.id,
      eventType: event.type,
      stripeObjectId: event.subscription?.id ?? null,
    });
    return recorded ? { kind: 'ignored' } : { kind: 'duplicate' };
  }

  const sub = event.subscription;
  const targetState = billingStateForStripeStatus(sub.status);
  if (targetState === null) {
    logger.warn(
      { eventId: event.id, status: sub.status },
      'stripe-billing webhook: unrecognized subscription status, not transitioning (fail-closed)',
    );
    const recorded = await recordStripeEvent({
      stripeEventId: event.id,
      eventType: event.type,
      stripeObjectId: sub.id,
    });
    return recorded ? { kind: 'ignored' } : { kind: 'duplicate' };
  }

  // Resolve tenant before entering tenant context. Stripe events carry only
  // Stripe ids; the mapping row is the authoritative join back to Reeve.
  const tenantId = await resolveTenantFromStripeIds({
    stripeCustomerId: sub.customerId,
    stripeSubscriptionId: sub.id,
  });
  if (tenantId === null) {
    logger.warn(
      { eventId: event.id, customerId: sub.customerId },
      'stripe-billing webhook: no tenant mapping for Stripe customer; recorded, not applied',
    );
    const recorded = await recordStripeEvent({
      stripeEventId: event.id,
      eventType: event.type,
      stripeObjectId: sub.id,
    });
    return recorded ? { kind: 'unmapped' } : { kind: 'duplicate' };
  }

  return applyStripeSubscriptionWebhook({
    tenantId,
    stripeEventId: event.id,
    eventType: event.type,
    stripeSubscriptionId: sub.id,
    stripePriceId: sub.priceId,
    stripeStatus: sub.status,
    billingState: targetState,
    meta: {
      actor: STRIPE_WEBHOOK_ACTOR.id,
      reason: `stripe webhook ${event.type}: subscription ${sub.status}`,
    },
  });
}
