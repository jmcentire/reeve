// Drain PLATFORM Stripe billing webhooks from Herald and map each verified
// subscription event onto the tenant's billing_state.
//
// Flow per drained Herald message:
//   1. Verify the Stripe signature via the PLATFORM billing adapter
//      (constructEvent). FAIL-CLOSED: an unverifiable / malformed event is
//      NEVER applied — it is acked (so Herald stops redelivering a payload we
//      can never trust) but drives no transition.
//   2. Dedup on the Stripe event id (claimStripeEvent, ON CONFLICT DO NOTHING).
//      The first pass claims + processes; a re-delivered event is a no-op, so
//      one Stripe event id drives at most ONE billing_state transition.
//   3. Resolve the tenant from the Stripe customer/subscription id via the
//      BYPASSRLS auth pool (the event has no tenant context).
//   4. Map subscription.status -> billing_state (pure domain rule) and call
//      setBillingState with the PLATFORM actor { kind:'platform_admin',
//      id:'system:stripe-webhook' }. billing_state is admin-only; the VERIFIED
//      Stripe signature is the authority — never a self_serve / client value.
//   5. Ack the Herald message.
//
// The ack happens for verified-and-applied, verified-but-unmapped, AND
// unverifiable messages, because in every case re-delivery would not change
// the outcome (a bad signature stays bad; an unmapped tenant stays unmapped
// until provisioned, at which point a fresh event arrives). A transient
// FAILURE (DB down mid-transition) does NOT ack — the message stays queued and
// Herald redelivers; the event-id dedup makes that redelivery safe.

import type { HeraldClient } from '../adapters/herald/interface.js';
import type { PlatformBilling } from '../adapters/payments/stripe-billing-interface.js';
import {
  billingStateForStripeStatus,
  isSubscriptionEventType,
} from '../domain/stripe-billing-events.js';
import type { LifecycleActor } from '../domain/tenant-lifecycle.js';
import { logger } from '../observability/logger.js';
import {
  claimStripeEvent,
  resolveTenantFromStripeIds,
  updateSubscriptionStateFromWebhook,
} from '../persistence/platform-billing.js';
import { setBillingState } from './provisioning-service.js';

// The PLATFORM actor for webhook-driven billing transitions. billing_state is
// admin-only authority; the verified Stripe event signature is what grants it.
// A stable system marker id so the audit trail shows the source clearly.
export const STRIPE_WEBHOOK_ACTOR: LifecycleActor = {
  kind: 'platform_admin',
  id: 'system:stripe-webhook',
};

export interface DrainStripeBillingWebhooksArgs {
  readonly herald: HeraldClient;
  readonly billing: PlatformBilling;
  // The Herald endpoint name Stripe billing webhooks land on.
  readonly endpoint: string;
}

export interface DrainResult {
  readonly polled: number;
  readonly applied: number; // billing_state transitions driven
  readonly duplicates: number; // already-seen event ids skipped
  readonly unmapped: number; // verified events with no tenant mapping
  readonly rejected: number; // invalid signature / malformed (fail-closed)
  readonly ignored: number; // verified non-subscription events
  readonly failed: number; // transient errors (NOT acked; will redeliver)
}

export async function drainStripeBillingWebhooks(
  args: DrainStripeBillingWebhooksArgs,
): Promise<DrainResult> {
  const { herald, billing, endpoint } = args;
  let applied = 0;
  let duplicates = 0;
  let unmapped = 0;
  let rejected = 0;
  let ignored = 0;
  let failed = 0;

  const poll = await herald.pollMessages(endpoint);

  for (const message of poll.messages) {
    const signatureHeader = message.headers['stripe-signature'] ?? '';
    const verification = billing.constructEvent({
      payload: message.body,
      signatureHeader,
    });

    // FAIL-CLOSED: never apply an unverifiable / malformed event. Ack so
    // Herald stops redelivering a payload we can never trust.
    if (verification.kind !== 'verified') {
      logger.warn(
        { endpoint, reason: verification.reason, kind: verification.kind },
        'stripe-billing drain: rejecting unverifiable webhook (fail-closed)',
      );
      rejected += 1;
      await herald.ack(endpoint, message.messageId);
      continue;
    }

    const event = verification.event;

    try {
      // Dedup on the Stripe event id. First pass claims; re-delivery skips.
      const claimed = await claimStripeEvent({
        stripeEventId: event.id,
        eventType: event.type,
        heraldMessageId: message.messageId,
        stripeObjectId: event.subscription?.id ?? null,
      });
      if (!claimed) {
        duplicates += 1;
        await herald.ack(endpoint, message.messageId);
        continue;
      }

      // Only subscription events drive billing_state. Other verified events
      // are recorded (claimed above) + acked but change no entitlement.
      if (!isSubscriptionEventType(event.type) || !event.subscription) {
        ignored += 1;
        await herald.ack(endpoint, message.messageId);
        continue;
      }

      const sub = event.subscription;
      const targetState = billingStateForStripeStatus(sub.status);
      // FAIL-CLOSED on an unrecognized Stripe status: record the raw status
      // but do NOT transition entitlement.
      if (targetState === null) {
        logger.warn(
          { endpoint, eventId: event.id, status: sub.status },
          'stripe-billing drain: unrecognized subscription status, not transitioning (fail-closed)',
        );
        ignored += 1;
        await herald.ack(endpoint, message.messageId);
        continue;
      }

      // Resolve tenant from the Stripe ids (BYPASSRLS, no tenant context yet).
      const tenantId = await resolveTenantFromStripeIds({
        stripeCustomerId: sub.customerId,
        stripeSubscriptionId: sub.id,
      });
      if (tenantId === null) {
        logger.warn(
          { endpoint, eventId: event.id, customerId: sub.customerId },
          'stripe-billing drain: no tenant mapping for Stripe customer; recorded, not applied',
        );
        unmapped += 1;
        await herald.ack(endpoint, message.messageId);
        continue;
      }

      // Drive the transition with the PLATFORM actor. setBillingState
      // authorizes the actor (platform_admin) BEFORE the write; a self_serve
      // actor would be refused. Idempotent: a self-transition is a no-op.
      await setBillingState({
        actor: STRIPE_WEBHOOK_ACTOR,
        tenantId,
        billingState: targetState,
        reason: `stripe webhook ${event.type}: subscription ${sub.status}`,
      });
      // Persist the latest observed Stripe sub id/price/status for the tenant.
      await updateSubscriptionStateFromWebhook({
        tenantId,
        stripeSubscriptionId: sub.id,
        stripePriceId: sub.priceId,
        status: sub.status,
      });

      applied += 1;
      await herald.ack(endpoint, message.messageId);
    } catch (err) {
      // Transient failure: do NOT ack. Herald redelivers; the event-id dedup
      // makes redelivery safe (the claim either already happened — skip — or
      // failed before the transition — retry cleanly).
      logger.error(
        { endpoint, eventId: event.id, err: err instanceof Error ? err.message : String(err) },
        'stripe-billing drain: processing failed; leaving message queued for redelivery',
      );
      failed += 1;
    }
  }

  return {
    polled: poll.messages.length,
    applied,
    duplicates,
    unmapped,
    rejected,
    ignored,
    failed,
  };
}
