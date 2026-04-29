// External payment persistence: bitemporal versioned upsert,
// idempotency on identical re-imports, status-change versioning,
// per-customer history queries, and back-fill mechanics.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { findOrCreateCustomerByEmail } from '../../../src/persistence/customer-emails.js';
import {
  backfillPaymentCustomerLinks,
  getExternalPaymentByExternalId,
  listPaymentVersions,
  listPaymentsForCustomer,
  upsertExternalPayment,
} from '../../../src/persistence/external-payments.js';
import { mustBeDefined } from '../../_helpers/assertions.js';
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

describe('external_payments persistence', () => {
  it('inserts a new payment and reports action="inserted"', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'bob@cust.example');
    const result = await upsertExternalPayment(tenant.id, {
      externalVendor: 'stripe',
      externalId: 'ch_001',
      customerId: customer.customerId,
      externalCustomerId: 'cus_bob',
      amountCents: 15000,
      currency: 'usd',
      status: 'succeeded',
      description: 'Plumbing visit',
      occurredAt: new Date('2026-04-15T12:00:00Z'),
      refundedAmountCents: 0,
      raw: { id: 'ch_001' },
    });
    expect(result.action).toBe('inserted');
    expect(result.payment.amountCents).toBe(15000);
    expect(result.payment.status).toBe('succeeded');
    expect(result.payment.validFrom).toBeInstanceOf(Date);
    expect(result.payment.validUntil).toBeNull();

    const fetched = mustBeDefined(
      await getExternalPaymentByExternalId(tenant.id, 'stripe', 'ch_001'),
    );
    expect(fetched.id).toBe(result.payment.id);
  });

  it('reports action="unchanged" on identical re-imports (no churn)', async () => {
    const tenant = await createTestTenant();
    const args = {
      externalVendor: 'stripe',
      externalId: 'ch_idem',
      customerId: null,
      externalCustomerId: 'cus_x',
      amountCents: 10000,
      currency: 'usd',
      status: 'succeeded' as const,
      description: 'idempotent',
      occurredAt: new Date('2026-04-15T12:00:00Z'),
      refundedAmountCents: 0,
      raw: { stable: true },
    };
    await upsertExternalPayment(tenant.id, args);
    const second = await upsertExternalPayment(tenant.id, args);
    const third = await upsertExternalPayment(tenant.id, args);
    expect(second.action).toBe('unchanged');
    expect(third.action).toBe('unchanged');

    const versions = await listPaymentVersions(tenant.id, 'stripe', 'ch_idem');
    expect(versions).toHaveLength(1);
  });

  it('versions a payment when its status changes (succeeded → refunded)', async () => {
    const tenant = await createTestTenant();
    await upsertExternalPayment(tenant.id, {
      externalVendor: 'stripe',
      externalId: 'ch_refund',
      customerId: null,
      externalCustomerId: null,
      amountCents: 20000,
      currency: 'usd',
      status: 'succeeded',
      description: 'will be refunded',
      occurredAt: new Date('2026-04-15T12:00:00Z'),
      refundedAmountCents: 0,
      raw: { v: 1 },
    });
    const refunded = await upsertExternalPayment(tenant.id, {
      externalVendor: 'stripe',
      externalId: 'ch_refund',
      customerId: null,
      externalCustomerId: null,
      amountCents: 20000,
      currency: 'usd',
      status: 'refunded',
      description: 'will be refunded',
      occurredAt: new Date('2026-04-15T12:00:00Z'),
      refundedAmountCents: 20000,
      raw: { v: 2, refund: 'ref_x' },
    });
    expect(refunded.action).toBe('versioned');

    const versions = await listPaymentVersions(tenant.id, 'stripe', 'ch_refund');
    expect(versions).toHaveLength(2);
    // Older version is closed; newer is current.
    const oldest = versions[0];
    const newest = versions[versions.length - 1];
    expect(oldest?.validUntil).toBeInstanceOf(Date);
    expect(oldest?.status).toBe('succeeded');
    expect(newest?.validUntil).toBeNull();
    expect(newest?.status).toBe('refunded');
    // Continuous timeline.
    expect(oldest?.validUntil?.getTime()).toBe(newest?.validFrom.getTime());
  });

  it('listPaymentsForCustomer returns current view by default and full history with version="all"', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'multi@cust.example');
    await upsertExternalPayment(tenant.id, {
      externalVendor: 'stripe',
      externalId: 'ch_a',
      customerId: customer.customerId,
      externalCustomerId: null,
      amountCents: 10000,
      currency: 'usd',
      status: 'succeeded',
      description: null,
      occurredAt: new Date('2026-04-15T12:00:00Z'),
      refundedAmountCents: 0,
      raw: {},
    });
    await upsertExternalPayment(tenant.id, {
      externalVendor: 'stripe',
      externalId: 'ch_a',
      customerId: customer.customerId,
      externalCustomerId: null,
      amountCents: 10000,
      currency: 'usd',
      status: 'refunded',
      description: null,
      occurredAt: new Date('2026-04-15T12:00:00Z'),
      refundedAmountCents: 10000,
      raw: { refund: true },
    });

    const current = await listPaymentsForCustomer(tenant.id, customer.customerId);
    expect(current).toHaveLength(1);
    expect(current[0]?.status).toBe('refunded');

    const all = await listPaymentsForCustomer(tenant.id, customer.customerId, {
      version: 'all',
    });
    expect(all).toHaveLength(2);
  });

  it('backfillPaymentCustomerLinks links current rows but leaves closed versions alone', async () => {
    const tenant = await createTestTenant();
    // Insert + version a payment WITH a Stripe customer reference but
    // no reeve customer yet.
    await upsertExternalPayment(tenant.id, {
      externalVendor: 'stripe',
      externalId: 'ch_late',
      customerId: null,
      externalCustomerId: 'cus_late',
      amountCents: 10000,
      currency: 'usd',
      status: 'succeeded',
      description: null,
      occurredAt: new Date('2026-04-15T12:00:00Z'),
      refundedAmountCents: 0,
      raw: { v: 1 },
    });
    await upsertExternalPayment(tenant.id, {
      externalVendor: 'stripe',
      externalId: 'ch_late',
      customerId: null,
      externalCustomerId: 'cus_late',
      amountCents: 10000,
      currency: 'usd',
      status: 'refunded',
      description: null,
      occurredAt: new Date('2026-04-15T12:00:00Z'),
      refundedAmountCents: 10000,
      raw: { v: 2 },
    });

    // Now the Stripe customer arrives and we know the reeve customer.
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'late@cust.example');
    const linked = await backfillPaymentCustomerLinks(
      tenant.id,
      'stripe',
      'cus_late',
      customer.customerId,
    );
    expect(linked).toBe(1);

    // Current row got linked.
    const current = mustBeDefined(
      await getExternalPaymentByExternalId(tenant.id, 'stripe', 'ch_late'),
    );
    expect(current.customerId).toBe(customer.customerId);

    // Closed version stays customer_id=NULL (it was the truth at that
    // moment). The audit shows when the link came in.
    const versions = await listPaymentVersions(tenant.id, 'stripe', 'ch_late');
    const closed = versions.find((v) => v.validUntil !== null);
    expect(closed?.customerId).toBeNull();
  });

  it('isolates payments across tenants (RLS)', async () => {
    const tenantA = await createTestTenant('a');
    const tenantB = await createTestTenant('b');
    await upsertExternalPayment(tenantA.id, {
      externalVendor: 'stripe',
      externalId: 'ch_iso',
      customerId: null,
      externalCustomerId: null,
      amountCents: 100,
      currency: 'usd',
      status: 'succeeded',
      description: null,
      occurredAt: new Date(),
      refundedAmountCents: 0,
      raw: {},
    });
    const fromB = await getExternalPaymentByExternalId(tenantB.id, 'stripe', 'ch_iso');
    expect(fromB).toBeNull();
  });
});
