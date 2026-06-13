// Persistence for PLATFORM subscription billing.
//
// Two surfaces, two access patterns:
//
//   platform_billing_subscriptions — TENANT-SCOPED (tenant_id, FORCE RLS). The
//     tenant <-> Stripe mapping. Writes go through withTenant (the tenant
//     owns its own subscription row). The webhook RESOLVER, however, runs
//     before any tenant context exists (a Stripe event carries only Stripe
//     ids), so it looks up tenant_id via the BYPASSRLS auth pool — exactly how
//     the Telnyx webhook resolves tenant existence pre-context. RLS still
//     isolates every application-path read/write.
//
//   stripe_webhook_events — PLATFORM-WIDE dedup ledger, NO tenant_id, outside
//     the tenant-RLS regime. Inserted via withSystem (no tenant context).
//     ON CONFLICT DO NOTHING is the idempotency guarantee: one Stripe event id
//     is processed at most once.
//
// depcruise: persistence/ imports domain/ + pg only.

import type { BillingState, TenantId } from '../domain/types.js';
import { tenantId as toTenantId } from '../domain/types.js';
import { getAuthPool } from './auth-pool.js';
import { withSystem, withTenant } from './tenant-context.js';
import type { TransitionMeta } from './tenant-lifecycle.js';
import { transitionBillingStateIn } from './tenant-lifecycle.js';

// ─── platform_billing_subscriptions ────────────────────────────────────────

export interface PlatformBillingSubscriptionRow {
  readonly tenantId: TenantId;
  readonly stripeCustomerId: string;
  readonly stripeSubscriptionId: string | null;
  readonly stripePriceId: string | null;
  readonly lastStripeStatus: string | null;
}

interface SubRow {
  readonly tenant_id: string;
  readonly stripe_customer_id: string;
  readonly stripe_subscription_id: string | null;
  readonly stripe_price_id: string | null;
  readonly last_stripe_status: string | null;
}

function toRow(r: SubRow): PlatformBillingSubscriptionRow {
  return {
    tenantId: toTenantId(r.tenant_id),
    stripeCustomerId: r.stripe_customer_id,
    stripeSubscriptionId: r.stripe_subscription_id,
    stripePriceId: r.stripe_price_id,
    lastStripeStatus: r.last_stripe_status,
  };
}

const SUB_COLS =
  'tenant_id, stripe_customer_id, stripe_subscription_id, stripe_price_id, last_stripe_status';

// Upsert the tenant's platform Stripe customer. Idempotent on tenant_id (the
// PRIMARY KEY): re-running with the same customer is a no-op write; a changed
// customer id (re-provisioned) updates it. Tenant-scoped (withTenant).
export async function upsertPlatformCustomer(args: {
  readonly tenantId: TenantId;
  readonly stripeCustomerId: string;
}): Promise<PlatformBillingSubscriptionRow> {
  return withTenant(args.tenantId, async (client) => {
    const result = await client.query<SubRow>(
      `INSERT INTO platform_billing_subscriptions (tenant_id, stripe_customer_id)
         VALUES ($1, $2)
       ON CONFLICT (tenant_id) DO UPDATE
         SET stripe_customer_id = EXCLUDED.stripe_customer_id,
             updated_at = now()
       RETURNING ${SUB_COLS}`,
      [args.tenantId, args.stripeCustomerId],
    );
    const row = result.rows[0];
    if (!row) throw new Error('upsertPlatformCustomer: no row returned');
    return toRow(row);
  });
}

// Record the subscription created for a tenant (sub id + price + initial
// status). Tenant-scoped. The customer row must already exist (upsert above).
export async function recordPlatformSubscription(args: {
  readonly tenantId: TenantId;
  readonly stripeSubscriptionId: string;
  readonly stripePriceId: string | null;
  readonly status: string;
}): Promise<PlatformBillingSubscriptionRow> {
  return withTenant(args.tenantId, async (client) => {
    const result = await client.query<SubRow>(
      `UPDATE platform_billing_subscriptions
          SET stripe_subscription_id = $2,
              stripe_price_id = $3,
              last_stripe_status = $4,
              updated_at = now()
        WHERE tenant_id = $1
      RETURNING ${SUB_COLS}`,
      [args.tenantId, args.stripeSubscriptionId, args.stripePriceId, args.status],
    );
    const row = result.rows[0];
    if (!row) throw new Error('recordPlatformSubscription: no customer row for tenant');
    return toRow(row);
  });
}

// Read the tenant's subscription row (tenant-scoped). Null when none exists.
export async function getPlatformSubscriptionForTenant(
  tenantId: TenantId,
): Promise<PlatformBillingSubscriptionRow | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<SubRow>(
      `SELECT ${SUB_COLS} FROM platform_billing_subscriptions WHERE tenant_id = $1`,
      [tenantId],
    );
    const row = result.rows[0];
    return row ? toRow(row) : null;
  });
}

// Resolve the tenant_id that owns a Stripe customer/subscription id. Runs on
// the BYPASSRLS auth pool because the webhook drain has NO tenant context yet
// (a Stripe event carries only Stripe ids). Matches either the customer id or
// the subscription id. Returns null when no mapping exists (an event for a
// tenant we never provisioned — recorded as seen, never applied).
export async function resolveTenantFromStripeIds(args: {
  readonly stripeCustomerId: string;
  readonly stripeSubscriptionId: string | null;
}): Promise<TenantId | null> {
  const pool = getAuthPool();
  const result = await pool.query<{ tenant_id: string }>(
    `SELECT tenant_id
       FROM platform_billing_subscriptions
      WHERE stripe_customer_id = $1
         OR ($2::text IS NOT NULL AND stripe_subscription_id = $2)
      LIMIT 1`,
    [args.stripeCustomerId, args.stripeSubscriptionId],
  );
  const row = result.rows[0];
  return row ? toTenantId(row.tenant_id) : null;
}

type PgClient = Parameters<Parameters<typeof withTenant>[1]>[0];

// Persist the latest observed Stripe subscription id/price/status for a tenant
// from a webhook (tenant-scoped, after the webhook resolved + entered context).
export async function updateSubscriptionStateFromWebhook(args: {
  readonly tenantId: TenantId;
  readonly stripeSubscriptionId: string;
  readonly stripePriceId: string | null;
  readonly status: string;
}): Promise<void> {
  await withTenant(args.tenantId, async (client) => {
    await updateSubscriptionStateFromWebhookIn(client, args);
  });
}

async function updateSubscriptionStateFromWebhookIn(
  client: PgClient,
  args: {
    readonly tenantId: TenantId;
    readonly stripeSubscriptionId: string;
    readonly stripePriceId: string | null;
    readonly status: string;
  },
): Promise<void> {
  const result = await client.query(
    `UPDATE platform_billing_subscriptions
        SET stripe_subscription_id = $2,
            stripe_price_id = COALESCE($3, stripe_price_id),
            last_stripe_status = $4,
            updated_at = now()
      WHERE tenant_id = $1`,
    [args.tenantId, args.stripeSubscriptionId, args.stripePriceId, args.status],
  );
  if (result.rowCount !== 1) {
    throw new Error('updateSubscriptionStateFromWebhook: no subscription mapping row for tenant');
  }
}

// ─── stripe_webhook_events (dedup ledger) ───────────────────────────────────

// Record a Stripe event that does not need a tenant-scoped transition
// (ignored/unmapped events). The insert is the idempotency point for those
// outcomes: once recorded, a Stripe retry is acknowledged as a duplicate.
//
// Platform-wide ledger (no tenant_id) -> withSystem, no tenant context.
export async function recordStripeEvent(args: {
  readonly stripeEventId: string;
  readonly eventType: string;
  readonly stripeObjectId: string | null;
}): Promise<boolean> {
  return withSystem(async (client) => {
    await client.query('BEGIN');
    try {
      const result = await client.query<{ stripe_event_id: string }>(
        `INSERT INTO stripe_webhook_events
           (stripe_event_id, event_type, stripe_object_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (stripe_event_id) DO NOTHING
         RETURNING stripe_event_id`,
        [args.stripeEventId, args.eventType, args.stripeObjectId],
      );
      await client.query('COMMIT');
      return result.rows.length > 0;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    }
  });
}

// Apply a mapped Stripe subscription event atomically:
//   1. insert the event id into the platform-wide dedup ledger,
//   2. transition tenants.billing_state (including its append-only receipt),
//   3. update platform_billing_subscriptions with the latest Stripe state.
//
// All three happen inside ONE tenant transaction. The unique insert blocks a
// concurrent duplicate until the first transaction commits; if the first
// transaction rolls back, the retry can claim and apply the event cleanly.
// This avoids claim-before-transition loss on transient failure.
export async function applyStripeSubscriptionWebhook(args: {
  readonly tenantId: TenantId;
  readonly stripeEventId: string;
  readonly eventType: string;
  readonly stripeSubscriptionId: string;
  readonly stripePriceId: string | null;
  readonly stripeStatus: string;
  readonly billingState: BillingState;
  readonly meta: TransitionMeta;
}): Promise<
  { readonly kind: 'applied'; readonly changed: boolean } | { readonly kind: 'duplicate' }
> {
  return withTenant(args.tenantId, async (client) => {
    const result = await client.query<{ stripe_event_id: string }>(
      `INSERT INTO stripe_webhook_events
         (stripe_event_id, event_type, stripe_object_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (stripe_event_id) DO NOTHING
       RETURNING stripe_event_id`,
      [args.stripeEventId, args.eventType, args.stripeSubscriptionId],
    );
    if (result.rows.length === 0) {
      return { kind: 'duplicate' };
    }

    const transition = await transitionBillingStateIn(
      client,
      args.tenantId,
      args.billingState,
      args.meta,
    );
    await updateSubscriptionStateFromWebhookIn(client, {
      tenantId: args.tenantId,
      stripeSubscriptionId: args.stripeSubscriptionId,
      stripePriceId: args.stripePriceId,
      status: args.stripeStatus,
    });

    return { kind: 'applied', changed: transition.changed };
  });
}

// Whether a Stripe event id has already been recorded. Test/diagnostic helper.
export async function stripeEventSeen(stripeEventId: string): Promise<boolean> {
  return withSystem(async (client) => {
    const result = await client.query<{ exists: boolean }>(
      'SELECT EXISTS (SELECT 1 FROM stripe_webhook_events WHERE stripe_event_id = $1) AS exists',
      [stripeEventId],
    );
    return result.rows[0]?.exists === true;
  });
}
