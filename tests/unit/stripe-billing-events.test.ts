// Unit tests for the PURE Stripe subscription.status -> billing_state mapping.
// No I/O, no Stripe SDK.

import { describe, expect, it } from 'vitest';
import {
  type StripeSubscriptionStatus,
  billingStateForStripeStatus,
  isSubscriptionEventType,
} from '../../src/domain/stripe-billing-events.js';

describe('billingStateForStripeStatus', () => {
  const cases: ReadonlyArray<[StripeSubscriptionStatus, string]> = [
    ['active', 'active'],
    ['trialing', 'trialing'],
    ['past_due', 'past_due'],
    ['unpaid', 'past_due'],
    ['canceled', 'canceled'],
    ['incomplete', 'none'],
    ['incomplete_expired', 'canceled'],
    ['paused', 'past_due'],
  ];

  for (const [status, expected] of cases) {
    it(`maps '${status}' -> '${expected}'`, () => {
      expect(billingStateForStripeStatus(status)).toBe(expected);
    });
  }

  it('FAIL-CLOSED: returns null for an unrecognized status', () => {
    expect(billingStateForStripeStatus('some_future_stripe_status')).toBeNull();
    expect(billingStateForStripeStatus('')).toBeNull();
    expect(billingStateForStripeStatus('ACTIVE')).toBeNull(); // case-sensitive
  });

  it('every {active,trialing} maps into a billing-permits-external state', () => {
    // active/trialing are exactly the states effectiveExternalAuthority allows.
    expect(billingStateForStripeStatus('active')).toBe('active');
    expect(billingStateForStripeStatus('trialing')).toBe('trialing');
  });

  it('every blocking Stripe status maps into a non-permitting billing_state', () => {
    for (const blocked of ['past_due', 'unpaid', 'canceled', 'incomplete', 'incomplete_expired']) {
      const state = billingStateForStripeStatus(blocked);
      expect(state).not.toBeNull();
      expect(['none', 'past_due', 'canceled']).toContain(state);
    }
  });
});

describe('isSubscriptionEventType', () => {
  it('recognizes the customer.subscription.* lifecycle events', () => {
    expect(isSubscriptionEventType('customer.subscription.created')).toBe(true);
    expect(isSubscriptionEventType('customer.subscription.updated')).toBe(true);
    expect(isSubscriptionEventType('customer.subscription.deleted')).toBe(true);
  });

  it('does not treat invoice/charge events as subscription events', () => {
    expect(isSubscriptionEventType('invoice.paid')).toBe(false);
    expect(isSubscriptionEventType('charge.succeeded')).toBe(false);
    expect(isSubscriptionEventType('customer.created')).toBe(false);
  });
});
