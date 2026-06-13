// PURE domain mapping: a Stripe subscription.status -> the Reeve billing_state.
//
// No Stripe SDK, no I/O. The webhook drain (jobs/) verifies the Stripe event
// signature in the adapter, extracts the subscription status, and calls this
// to decide which billing_state to drive. Keeping the mapping pure means the
// rule is unit-testable without a Stripe sandbox and the same table is used
// by the adapter-contract test and the live path.
//
// Reeve's billing_state (domain/tenant-lifecycle.ts) is a deliberately small
// set: none | trialing | active | past_due | canceled. Stripe's
// Subscription.status enum is larger, so several Stripe statuses fold into one
// Reeve state:
//
//   active                     -> active     (paying; external actions allowed)
//   trialing                   -> trialing   (trial window; external allowed)
//   past_due                   -> past_due   (payment failed; BLOCKED)
//   unpaid                     -> past_due   (dunning exhausted but not yet
//                                             canceled; treat as BLOCKED, not
//                                             canceled, so a recovered card
//                                             reactivates)
//   canceled                   -> canceled   (subscription ended; BLOCKED)
//   incomplete                 -> none        (initial payment not yet
//                                             confirmed; no entitlement yet)
//   incomplete_expired         -> canceled   (initial payment never confirmed;
//                                             the subscription is dead)
//   paused                     -> past_due   (paused collection; no entitlement
//                                             until resumed; BLOCKED but
//                                             recoverable)
//
// FAIL-CLOSED: an unknown / unrecognized Stripe status maps to null. The
// caller MUST NOT drive a billing_state transition on a null result — an
// unrecognized status is treated as "do not change entitlement", never as an
// implicit grant. This is the safe default: a Stripe enum addition we have not
// reasoned about does not silently unblock (or block) a tenant.

import type { BillingState } from './tenant-lifecycle.js';

// The Stripe subscription statuses we explicitly recognize. Mirrors
// Stripe.Subscription.Status; kept as a literal union so adding a Stripe
// status forces a deliberate mapping decision here rather than a silent fold.
export type StripeSubscriptionStatus =
  | 'active'
  | 'trialing'
  | 'past_due'
  | 'unpaid'
  | 'canceled'
  | 'incomplete'
  | 'incomplete_expired'
  | 'paused';

const STATUS_TO_BILLING_STATE: Readonly<Record<StripeSubscriptionStatus, BillingState>> = {
  active: 'active',
  trialing: 'trialing',
  past_due: 'past_due',
  unpaid: 'past_due',
  canceled: 'canceled',
  incomplete: 'none',
  incomplete_expired: 'canceled',
  paused: 'past_due',
};

// Map a raw Stripe subscription.status string to a Reeve billing_state.
// Returns null (fail-closed) for any status we do not explicitly recognize;
// the caller must NOT transition billing_state on null.
export function billingStateForStripeStatus(rawStatus: string): BillingState | null {
  if (Object.hasOwn(STATUS_TO_BILLING_STATE, rawStatus)) {
    return STATUS_TO_BILLING_STATE[rawStatus as StripeSubscriptionStatus];
  }
  return null;
}

// The set of Stripe event types whose data.object is a subscription whose
// status drives billing_state. Other event types (invoice.*, charge.*) are
// acknowledged + recorded as seen but do not transition billing_state in this
// slice — the subscription.* lifecycle is the single source of truth for
// entitlement.
export const SUBSCRIPTION_EVENT_TYPES: ReadonlySet<string> = new Set<string>([
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'customer.subscription.paused',
  'customer.subscription.resumed',
  'customer.subscription.trial_will_end',
]);

export function isSubscriptionEventType(eventType: string): boolean {
  return SUBSCRIPTION_EVENT_TYPES.has(eventType);
}
