// End-to-end direct Stripe Billing webhook flow through the production Hono
// app. Uses an injected PlatformBilling fake so the route wiring, signature
// branch, and persistence path are exercised without live Stripe keys.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  ConstructEventResult,
  PlatformBilling,
} from '../../src/adapters/payments/stripe-billing-interface.js';
import { setBillingState } from '../../src/jobs/provisioning-service.js';
import { closeAuthPool } from '../../src/persistence/auth-pool.js';
import { upsertPlatformCustomer } from '../../src/persistence/platform-billing.js';
import { getTenantById } from '../../src/persistence/tenants.js';
import { buildApp } from '../../src/web/server.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
} from '../integration/_helpers/db-test-fixtures.js';

registerTestHooks();

class FakeBilling implements PlatformBilling {
  async ensureCustomer(): Promise<never> {
    throw new Error('not used in webhook route tests');
  }

  async createSubscription(): Promise<never> {
    throw new Error('not used in webhook route tests');
  }

  constructEvent(args: { payload: string; signatureHeader: string }): ConstructEventResult {
    if (args.signatureHeader !== 'valid') {
      return { kind: 'invalid_signature', reason: 'forced invalid' };
    }
    const parsed = JSON.parse(args.payload) as Record<string, unknown>;
    if (parsed.malformed === true) {
      return { kind: 'malformed', reason: 'forced malformed' };
    }
    return {
      kind: 'verified',
      event: {
        id: parsed.id as string,
        type: parsed.type as string,
        subscription: parsed.subscription as {
          id: string;
          customerId: string;
          status: string;
          priceId: string | null;
        },
      },
    };
  }
}

let app: ReturnType<typeof buildApp>;

beforeAll(() => {
  app = buildApp({ secureCookies: false, platformBilling: new FakeBilling() });
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

function body(args: {
  eventId: string;
  customerId: string;
  status: string;
  subId?: string;
}): string {
  return JSON.stringify({
    id: args.eventId,
    type: 'customer.subscription.updated',
    subscription: {
      id: args.subId ?? `sub_${args.eventId}`,
      customerId: args.customerId,
      status: args.status,
      priceId: 'price_test',
    },
  });
}

async function postWebhook(bodyText: string, signature = 'valid') {
  return app.request('/webhooks/stripe-billing', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'stripe-signature': signature,
    },
    body: bodyText,
  });
}

describe('stripe billing webhook', () => {
  it('applies a verified subscription event through the production route', async () => {
    const tenant = await createTestTenant('stripe-route');
    await upsertPlatformCustomer({ tenantId: tenant.id, stripeCustomerId: 'cus_route_1' });

    const res = await postWebhook(
      body({ eventId: 'evt_route_1', customerId: 'cus_route_1', status: 'past_due' }),
    );

    expect(res.status).toBe(200);
    expect((await res.json()) as Record<string, unknown>).toMatchObject({
      ok: true,
      kind: 'applied',
    });
    expect((await getTenantById(tenant.id))?.billingState).toBe('past_due');
  });

  it('returns 401 for an invalid signature without applying anything', async () => {
    const tenant = await createTestTenant('stripe-route-invalid');
    await upsertPlatformCustomer({ tenantId: tenant.id, stripeCustomerId: 'cus_route_invalid' });

    const res = await postWebhook(
      body({ eventId: 'evt_route_invalid', customerId: 'cus_route_invalid', status: 'past_due' }),
      'invalid',
    );

    expect(res.status).toBe(401);
    expect((await getTenantById(tenant.id))?.billingState).toBe('active');
  });

  it('returns duplicate on a retry and does not re-apply a stale event', async () => {
    const tenant = await createTestTenant('stripe-route-dup');
    await upsertPlatformCustomer({ tenantId: tenant.id, stripeCustomerId: 'cus_route_dup' });
    const payload = body({
      eventId: 'evt_route_dup',
      customerId: 'cus_route_dup',
      status: 'past_due',
    });

    expect((await postWebhook(payload)).status).toBe(200);
    await setBillingState({
      actor: { kind: 'platform_admin', id: 'setup' },
      tenantId: tenant.id,
      billingState: 'active',
    });

    const retry = await postWebhook(payload);
    expect(retry.status).toBe(200);
    expect((await retry.json()) as Record<string, unknown>).toMatchObject({
      ok: true,
      kind: 'duplicate',
    });
    expect((await getTenantById(tenant.id))?.billingState).toBe('active');
  });
});
