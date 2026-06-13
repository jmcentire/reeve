-- migrate:up

-- PLATFORM subscription billing (Stripe Billing + Herald webhook relay).
--
-- This is the PLATFORM's billing of its tenants — one Stripe account that
-- Reeve owns, billing each tenant for the Reeve SaaS subscription. It is
-- NOT Stripe Connect (src/adapters/payments/stripe-connect.ts), which is the
-- tenant->customer payment rails where each tenant is its own merchant of
-- record. Two distinct Stripe surfaces:
--   - Connect Express:   per-tenant connected account, signet-scoped key.
--   - Platform Billing:  one platform Stripe account + key (this slice).
--
-- TWO tables:
--
--   platform_billing_subscriptions — the tenant <-> Stripe mapping. One row
--     per tenant once a platform customer + subscription exist. TENANT-SCOPED
--     business data (tenant_id NOT NULL) -> ENABLE + FORCE RLS + fail-closed
--     policy, exactly like every other business table (rls-meta-guard). The
--     Herald webhook drain resolves tenant_id from a Stripe customer/
--     subscription id via the BYPASSRLS auth pool BEFORE entering tenant
--     context, then drives setBillingState under that context.
--
--   stripe_webhook_events — the platform-wide dedup ledger for processed
--     Stripe events, keyed on the Stripe event id (evt_*). Idempotency: the
--     drain records the event id with ON CONFLICT DO NOTHING; a re-delivered
--     event (Herald at-least-once + Stripe retry) is a no-op on the second
--     pass, so one Stripe event id drives at most one billing_state
--     transition. This table has NO tenant_id column on purpose: billing
--     events arrive with no tenant context and the dedup key is platform-wide
--     (a Stripe event id is globally unique within the platform account), so
--     it lives OUTSIDE the tenant-RLS regime (like operation_manifest /
--     tessera_receipts) and does NOT trip the rls-meta-guard. Accessed only
--     via the privileged path (auth pool / withSystem).

CREATE TABLE public.platform_billing_subscriptions (
  tenant_id               uuid PRIMARY KEY
                            REFERENCES public.tenants (id) ON DELETE CASCADE,
  -- The platform Stripe customer for this tenant (cus_*). Unique so a
  -- webhook can resolve tenant_id from a customer id.
  stripe_customer_id      text NOT NULL UNIQUE,
  -- The platform subscription (sub_*). Nullable: a customer may exist before
  -- a subscription is created (e.g. a Checkout session that hasn't completed).
  -- Unique when present so the webhook resolves tenant_id from a sub id.
  stripe_subscription_id  text UNIQUE,
  -- The configured plan/price the subscription is on (price_*). Recorded for
  -- audit; the canonical price config lives in src/config / env.
  stripe_price_id         text,
  -- Last Stripe subscription.status we observed (mirrors Stripe's own enum:
  -- trialing|active|past_due|unpaid|canceled|incomplete|...). Free text so a
  -- new Stripe status never requires a migration; the domain mapping
  -- (stripe-billing-events.ts) decides the billing_state.
  last_stripe_status      text,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);

-- TENANT-SCOPED: ENABLE + FORCE RLS with the canonical fail-closed policy.
ALTER TABLE public.platform_billing_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_billing_subscriptions FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_billing_subscriptions_tenant_isolation
  ON public.platform_billing_subscriptions
  USING (tenant_id = public.app_current_tenant_id())
  WITH CHECK (tenant_id = public.app_current_tenant_id());

COMMENT ON TABLE public.platform_billing_subscriptions IS
  'PLATFORM subscription billing: tenant <-> Stripe customer/subscription mapping (one platform Stripe account, NOT Connect). The Herald webhook drain resolves tenant_id from a Stripe id here.';

-- Platform-wide dedup ledger for processed Stripe webhook events. NO
-- tenant_id column on purpose (see header) -> intentionally outside the
-- tenant-RLS regime. The privileged drain inserts ON CONFLICT DO NOTHING.
CREATE TABLE public.stripe_webhook_events (
  -- Stripe event id (evt_*). PRIMARY KEY = the idempotency guarantee.
  stripe_event_id     text PRIMARY KEY,
  event_type          text NOT NULL,
  -- The Herald message id we acked for this event, for trace/debug.
  herald_message_id   text,
  -- Resolved Stripe customer/subscription, recorded for audit (NOT a
  -- tenant_id; resolution to a tenant lives in
  -- platform_billing_subscriptions).
  stripe_object_id    text,
  processed_at        timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.stripe_webhook_events IS
  'Platform-wide dedup ledger for processed Stripe billing webhook events, keyed on the Stripe event id (evt_*). No tenant_id RLS: billing events arrive without tenant context and the dedup key is platform-wide; accessed only via the privileged path.';

-- migrate:down

DROP TABLE IF EXISTS public.stripe_webhook_events;
DROP POLICY IF EXISTS platform_billing_subscriptions_tenant_isolation
  ON public.platform_billing_subscriptions;
DROP TABLE IF EXISTS public.platform_billing_subscriptions;
