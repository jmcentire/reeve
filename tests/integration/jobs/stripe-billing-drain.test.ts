// PLATFORM subscription-billing drain — integration tests against a real
// Postgres (NEVER mock the DB). Stripe + Herald are at the contract boundary:
// a fake HeraldClient feeds messages and a fake PlatformBilling verifies them
// (no live keys). The DB does the real work: the dedup ledger + the
// billing_state transition + the tenant resolution all run against Postgres.
//
// Covers:
//   - the drain maps subscription.status -> billing_state via the PLATFORM
//     actor { kind:'platform_admin', id:'system:stripe-webhook' },
//   - idempotency: the SAME Stripe event id delivered twice -> exactly ONE
//     transition (the dedup ledger),
//   - a self_serve actor CANNOT drive billing_state (authority refused),
//   - fail-closed: an unverifiable event is acked but NOT applied,
//   - the effective_external_authority gate: none/past_due/canceled block,
//     active + provisioning-ready blocks/allows correctly.

import { afterAll, describe, expect, it } from 'vitest';
import type {
  HeraldClient,
  HeraldMessage,
  PollResult,
} from '../../../src/adapters/herald/interface.js';
import type {
  ConstructEventResult,
  PlatformBilling,
} from '../../../src/adapters/payments/stripe-billing-interface.js';
import type { LifecycleActor } from '../../../src/domain/tenant-lifecycle.js';
import type { TenantId } from '../../../src/domain/types.js';
import {
  STRIPE_WEBHOOK_ACTOR,
  drainStripeBillingWebhooks,
} from '../../../src/jobs/drain-stripe-billing-webhooks.js';
import {
  LifecycleAuthorityError,
  effectiveExternalAuthorityForTenant,
  setBillingState,
  setProvisioningState,
} from '../../../src/jobs/provisioning-service.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import {
  getPlatformSubscriptionForTenant,
  stripeEventSeen,
  upsertPlatformCustomer,
} from '../../../src/persistence/platform-billing.js';
import { getTenantById } from '../../../src/persistence/tenants.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

const ENDPOINT = 'stripe-billing';

// ─── Fakes at the contract boundary ─────────────────────────────────────────

interface QueuedMessage extends HeraldMessage {
  acked?: boolean;
}

// A fake Herald that hands out a fixed batch and records acks. pollMessages
// returns only un-acked messages so a re-poll after a drain reflects acks.
class FakeHerald implements HeraldClient {
  readonly messages: QueuedMessage[] = [];
  readonly ackedIds: string[] = [];

  enqueue(msg: HeraldMessage): void {
    this.messages.push({ ...msg });
  }

  async pollMessages(_endpoint: string): Promise<PollResult> {
    const live = this.messages.filter((m) => !m.acked);
    return { messages: live.map((m) => ({ ...m })), queueDepth: live.length, hasMore: false };
  }

  async ack(_endpoint: string, messageId: string): Promise<void> {
    this.ackedIds.push(messageId);
    const m = this.messages.find((x) => x.messageId === messageId);
    if (m) m.acked = true;
  }
}

// A fake PlatformBilling whose constructEvent just parses the JSON body we
// queued (the "verified" event). A body tagged { __invalid: true } returns
// invalid_signature, exercising the fail-closed path without real crypto.
class FakeBilling implements PlatformBilling {
  async ensureCustomer(): Promise<never> {
    throw new Error('not used in drain tests');
  }
  async createSubscription(): Promise<never> {
    throw new Error('not used in drain tests');
  }
  constructEvent(args: { payload: string; signatureHeader: string }): ConstructEventResult {
    const parsed = JSON.parse(args.payload) as Record<string, unknown>;
    if (parsed.__invalid === true) {
      return { kind: 'invalid_signature', reason: 'forced invalid' };
    }
    const sub = parsed.subscription as
      | { id: string; customerId: string; status: string; priceId: string | null }
      | undefined;
    return {
      kind: 'verified',
      event: {
        id: parsed.id as string,
        type: parsed.type as string,
        subscription: sub ?? null,
      },
    };
  }
}

function subscriptionEvent(args: {
  eventId: string;
  type?: string;
  subId: string;
  customerId: string;
  status: string;
  priceId?: string | null;
}): HeraldMessage {
  return {
    messageId: `msg_${args.eventId}`,
    body: JSON.stringify({
      id: args.eventId,
      type: args.type ?? 'customer.subscription.updated',
      subscription: {
        id: args.subId,
        customerId: args.customerId,
        status: args.status,
        priceId: args.priceId ?? 'price_test',
      },
    }),
    headers: { 'stripe-signature': 't=1,v1=deadbeef' },
    receivedAt: 1_700_000_000,
  };
}

async function seedTenantWithStripeCustomer(customerId: string): Promise<TenantId> {
  const tenant = await createTestTenant('billing');
  await upsertPlatformCustomer({ tenantId: tenant.id, stripeCustomerId: customerId });
  return tenant.id;
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('drainStripeBillingWebhooks: subscription.status -> billing_state', () => {
  it('maps past_due -> past_due via the PLATFORM actor and acks the message', async () => {
    const customerId = 'cus_pastdue_1';
    const tenantId = await seedTenantWithStripeCustomer(customerId);

    const herald = new FakeHerald();
    herald.enqueue(
      subscriptionEvent({
        eventId: 'evt_pastdue_1',
        subId: 'sub_1',
        customerId,
        status: 'past_due',
      }),
    );

    const result = await drainStripeBillingWebhooks({
      herald,
      billing: new FakeBilling(),
      endpoint: ENDPOINT,
    });

    expect(result.applied).toBe(1);
    expect(herald.ackedIds).toContain('msg_evt_pastdue_1');

    const tenant = await getTenantById(tenantId);
    expect(tenant?.billingState).toBe('past_due');

    // The mapping row recorded the latest Stripe status.
    const sub = await getPlatformSubscriptionForTenant(tenantId);
    expect(sub?.stripeSubscriptionId).toBe('sub_1');
    expect(sub?.lastStripeStatus).toBe('past_due');
  });

  it('maps active -> active and trialing -> trialing', async () => {
    const cActive = 'cus_active_1';
    const cTrial = 'cus_trial_1';
    const tActive = await seedTenantWithStripeCustomer(cActive);
    const tTrial = await seedTenantWithStripeCustomer(cTrial);
    // Move both off the default so the transition is observable.
    await setBillingState({
      actor: { kind: 'platform_admin', id: 'setup' },
      tenantId: tActive,
      billingState: 'past_due',
    });
    await setBillingState({
      actor: { kind: 'platform_admin', id: 'setup' },
      tenantId: tTrial,
      billingState: 'past_due',
    });

    const herald = new FakeHerald();
    herald.enqueue(
      subscriptionEvent({
        eventId: 'evt_active',
        subId: 'sub_a',
        customerId: cActive,
        status: 'active',
      }),
    );
    herald.enqueue(
      subscriptionEvent({
        eventId: 'evt_trial',
        subId: 'sub_t',
        customerId: cTrial,
        status: 'trialing',
      }),
    );

    const result = await drainStripeBillingWebhooks({
      herald,
      billing: new FakeBilling(),
      endpoint: ENDPOINT,
    });
    expect(result.applied).toBe(2);
    expect((await getTenantById(tActive))?.billingState).toBe('active');
    expect((await getTenantById(tTrial))?.billingState).toBe('trialing');
  });

  it('maps canceled -> canceled', async () => {
    const customerId = 'cus_cancel_1';
    const tenantId = await seedTenantWithStripeCustomer(customerId);
    const herald = new FakeHerald();
    herald.enqueue(
      subscriptionEvent({
        eventId: 'evt_cancel',
        type: 'customer.subscription.deleted',
        subId: 'sub_c',
        customerId,
        status: 'canceled',
      }),
    );
    await drainStripeBillingWebhooks({ herald, billing: new FakeBilling(), endpoint: ENDPOINT });
    expect((await getTenantById(tenantId))?.billingState).toBe('canceled');
  });
});

describe('drainStripeBillingWebhooks: idempotency on the Stripe event id', () => {
  it('the SAME event id delivered twice drives exactly ONE transition', async () => {
    const customerId = 'cus_idem_1';
    const tenantId = await seedTenantWithStripeCustomer(customerId);
    const billing = new FakeBilling();

    const first = new FakeHerald();
    first.enqueue(
      subscriptionEvent({ eventId: 'evt_idem', subId: 'sub_i', customerId, status: 'past_due' }),
    );
    const r1 = await drainStripeBillingWebhooks({ herald: first, billing, endpoint: ENDPOINT });
    expect(r1.applied).toBe(1);
    expect(await stripeEventSeen('evt_idem')).toBe(true);
    expect((await getTenantById(tenantId))?.billingState).toBe('past_due');

    // Bring the tenant back to active out-of-band; if the re-delivered event
    // were applied AGAIN it would flip back to past_due.
    await setBillingState({
      actor: { kind: 'platform_admin', id: 'setup' },
      tenantId,
      billingState: 'active',
    });

    // Re-deliver the SAME event id on a fresh poll (new message id, same evt id).
    const second = new FakeHerald();
    second.enqueue({
      ...subscriptionEvent({ eventId: 'evt_idem', subId: 'sub_i', customerId, status: 'past_due' }),
      messageId: 'msg_redelivered',
    });
    const r2 = await drainStripeBillingWebhooks({ herald: second, billing, endpoint: ENDPOINT });

    // Dedup hit: skipped (duplicate), NOT applied, and STILL acked.
    expect(r2.applied).toBe(0);
    expect(r2.duplicates).toBe(1);
    expect(second.ackedIds).toContain('msg_redelivered');
    // The out-of-band 'active' survived — no second transition.
    expect((await getTenantById(tenantId))?.billingState).toBe('active');
  });
});

describe('drainStripeBillingWebhooks: fail-closed + unmapped', () => {
  it('does NOT apply an unverifiable event but acks it (fail-closed)', async () => {
    const customerId = 'cus_failclosed';
    const tenantId = await seedTenantWithStripeCustomer(customerId);
    const herald = new FakeHerald();
    herald.enqueue({
      messageId: 'msg_invalid',
      body: JSON.stringify({ __invalid: true }),
      headers: { 'stripe-signature': 'bogus' },
      receivedAt: 1,
    });
    const result = await drainStripeBillingWebhooks({
      herald,
      billing: new FakeBilling(),
      endpoint: ENDPOINT,
    });
    expect(result.rejected).toBe(1);
    expect(result.applied).toBe(0);
    expect(herald.ackedIds).toContain('msg_invalid');
    // billing_state unchanged (default 'active' from the fixture).
    expect((await getTenantById(tenantId))?.billingState).toBe('active');
  });

  it('records but does not apply an event for an unmapped Stripe customer', async () => {
    const herald = new FakeHerald();
    herald.enqueue(
      subscriptionEvent({
        eventId: 'evt_unmapped',
        subId: 'sub_u',
        customerId: 'cus_never_provisioned',
        status: 'past_due',
      }),
    );
    const result = await drainStripeBillingWebhooks({
      herald,
      billing: new FakeBilling(),
      endpoint: ENDPOINT,
    });
    expect(result.unmapped).toBe(1);
    expect(result.applied).toBe(0);
    // The event id was recorded (claimed) so it is not reprocessed forever.
    expect(await stripeEventSeen('evt_unmapped')).toBe(true);
    expect(herald.ackedIds).toContain('msg_evt_unmapped');
  });
});

describe('billing authority: self_serve cannot drive billing_state', () => {
  it('refuses a self_serve actor (authority) — only the platform actor may', async () => {
    const tenant = await createTestTenant('auth');
    const selfServe: LifecycleActor = { kind: 'self_serve', id: 'session-x' };
    await expect(
      setBillingState({ actor: selfServe, tenantId: tenant.id, billingState: 'past_due' }),
    ).rejects.toBeInstanceOf(LifecycleAuthorityError);
    // The PLATFORM webhook actor IS allowed.
    await expect(
      setBillingState({
        actor: STRIPE_WEBHOOK_ACTOR,
        tenantId: tenant.id,
        billingState: 'past_due',
      }),
    ).resolves.toBeDefined();
    expect((await getTenantById(tenant.id))?.billingState).toBe('past_due');
  });
});

describe('effective_external_authority gate vs billing_state', () => {
  it('none / past_due / canceled block external authority; active allows', async () => {
    const tenant = await createTestTenant('gate');
    // The fixture is active + provisioning-ready + security-healthy, so the
    // ONLY dimension we vary here is billing_state.
    const platform: LifecycleActor = { kind: 'platform_admin', id: 'gate-test' };

    for (const blocked of ['none', 'past_due', 'canceled'] as const) {
      await setBillingState({ actor: platform, tenantId: tenant.id, billingState: blocked });
      const decision = await effectiveExternalAuthorityForTenant(tenant.id);
      expect(decision.allowed, `billing_state=${blocked} should block`).toBe(false);
      expect(decision.reason).toBe('billing_blocked');
    }

    // active + provisioning-ready + security-healthy + system nominal -> allowed.
    await setBillingState({ actor: platform, tenantId: tenant.id, billingState: 'active' });
    const allowed = await effectiveExternalAuthorityForTenant(tenant.id);
    expect(allowed.allowed).toBe(true);
  });

  it('a billing-active tenant that is NOT provisioning-ready is still blocked', async () => {
    const tenant = await createTestTenant('gate2');
    const platform: LifecycleActor = { kind: 'platform_admin', id: 'gate-test-2' };
    await setBillingState({ actor: platform, tenantId: tenant.id, billingState: 'active' });
    // Drop provisioning out of 'ready' so billing-active alone is insufficient.
    await setProvisioningState({
      actor: platform,
      tenantId: tenant.id,
      provisioningState: 'unprovisioned',
    });
    const decision = await effectiveExternalAuthorityForTenant(tenant.id);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe('not_provisioned');
  });
});
