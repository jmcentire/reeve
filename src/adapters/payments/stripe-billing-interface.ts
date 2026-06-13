// PLATFORM subscription-billing adapter interface.
//
// SEPARATE from the Connect Express interface (interface.ts / PaymentsConnect),
// which is the per-tenant payment rails where the tenant is merchant of
// record. This interface is the PLATFORM billing of tenants: one Stripe
// account, owned by Reeve, that creates a customer + a subscription per tenant
// on a configured plan/price. The verified Stripe subscription webhook then
// drives the tenant's billing_state.
//
// Two operations the slice needs:
//   - ensureCustomer:  create (idempotently) the platform Stripe customer for
//                      a tenant. Deterministic idempotency key (F-007) so a
//                      retried create returns the original customer.
//   - createSubscription: create a subscription for that customer on a price.
//                      Deterministic idempotency key so a retried create
//                      returns the original subscription rather than billing
//                      for a second one.
//
// Webhook verification (constructEvent) lives on the same adapter so the
// platform webhook-signing secret is configured in exactly one place.

export interface EnsurePlatformCustomerArgs {
  // Reeve's tenant id — recorded as Stripe customer metadata.tenant_id so a
  // webhook (which only carries Stripe ids) can be mapped back to a tenant,
  // and stored locally in platform_billing_subscriptions.
  readonly tenantId: string;
  readonly email: string;
  readonly name?: string;
  // F-007: deterministic idempotency key derived from the tenant id so a
  // retried create (crash before the local commit) returns the original
  // customer instead of minting a second one.
  readonly idempotencyKey: string;
}

export interface PlatformCustomerSummary {
  readonly id: string; // cus_*
  readonly email: string | null;
}

export interface CreatePlatformSubscriptionArgs {
  readonly customerId: string; // cus_*
  readonly priceId: string; // price_*
  // Trial length in days; 0 = no trial.
  readonly trialDays?: number;
  // Reeve's tenant id — recorded as subscription metadata.tenant_id.
  readonly tenantId: string;
  // F-007: deterministic idempotency key so a retried create returns the
  // original subscription rather than creating (and billing for) a second.
  readonly idempotencyKey: string;
}

export interface PlatformSubscriptionSummary {
  readonly id: string; // sub_*
  readonly customerId: string; // cus_*
  readonly priceId: string | null; // price_*
  readonly status: string; // Stripe subscription.status (raw)
}

// A verified Stripe billing webhook event, reduced to what the drain needs.
// The adapter verifies the signature (constructEvent) and returns this; the
// drain never sees an unverified payload.
export interface VerifiedStripeEvent {
  readonly id: string; // evt_*
  readonly type: string; // e.g. customer.subscription.updated
  // The subscription embedded in data.object, when the event is a
  // subscription event. null for non-subscription events.
  readonly subscription: {
    readonly id: string; // sub_*
    readonly customerId: string; // cus_*
    readonly status: string; // raw Stripe status
    readonly priceId: string | null; // price_* of the first item
  } | null;
}

export type ConstructEventResult =
  | { readonly kind: 'verified'; readonly event: VerifiedStripeEvent }
  // The signature did not verify, OR the webhook secret is not configured.
  // FAIL-CLOSED: the drain MUST NOT apply an unverifiable event.
  | { readonly kind: 'invalid_signature'; readonly reason: string }
  // The signature verified but the payload could not be parsed into the
  // shape we expect (missing id/type, malformed subscription object).
  | { readonly kind: 'malformed'; readonly reason: string };

export interface PlatformBilling {
  ensureCustomer(args: EnsurePlatformCustomerArgs): Promise<PlatformCustomerSummary>;
  createSubscription(args: CreatePlatformSubscriptionArgs): Promise<PlatformSubscriptionSummary>;
  // Verify a Stripe webhook payload + signature and reduce it to a
  // VerifiedStripeEvent. The signature/secret check is the AUTHORITY for the
  // billing_state transition — never a client-supplied value.
  constructEvent(args: {
    readonly payload: string;
    readonly signatureHeader: string;
  }): ConstructEventResult;
}
