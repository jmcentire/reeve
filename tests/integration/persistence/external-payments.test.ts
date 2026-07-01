// External payment persistence: bitemporal versioned upsert,
// idempotency on identical re-imports, status-change versioning,
// per-customer history queries, and back-fill mechanics.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { findOrCreateCustomerByEmail } from '../../../src/persistence/customer-emails.js';
import {
  type PaymentStatus,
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

  it('does not version an unchanged payment when raw keys are reordered (canonical compare)', async () => {
    // SEQ13: JSONB does not preserve key order; the stored `raw` reads back in
    // Postgres' normalized order, which typically differs from the incoming
    // object-literal order. An order-sensitive JSON.stringify compare would see
    // this identical-content re-import as "changed" and bump a new bitemporal
    // version on every poll. canonicalJson sorts keys at every level, so the
    // re-import is correctly seen as unchanged.
    const tenant = await createTestTenant();
    const base = {
      externalVendor: 'stripe',
      externalId: 'ch_reorder',
      customerId: null,
      externalCustomerId: 'cus_x',
      amountCents: 10000,
      currency: 'usd',
      status: 'succeeded' as const,
      description: 'reorder test',
      occurredAt: new Date('2026-04-15T12:00:00Z'),
      refundedAmountCents: 0,
    };
    const first = await upsertExternalPayment(tenant.id, {
      ...base,
      raw: { charge_id: 'ch_reorder', amount: 10000, currency: 'usd', nested: { z: 1, a: 2 } },
    });
    expect(first.action).toBe('inserted');

    // Same content, keys reordered at both the top level and inside `nested`.
    const second = await upsertExternalPayment(tenant.id, {
      ...base,
      raw: { nested: { a: 2, z: 1 }, currency: 'usd', amount: 10000, charge_id: 'ch_reorder' },
    });
    expect(second.action).toBe('unchanged');

    const versions = await listPaymentVersions(tenant.id, 'stripe', 'ch_reorder');
    expect(versions).toHaveLength(1);
  });

  it('versions a payment when only the raw JSON content changes', async () => {
    // Guards the other side of the canonical compare: a genuine change to
    // `raw` (not just key order) MUST still version.
    const tenant = await createTestTenant();
    const base = {
      externalVendor: 'stripe',
      externalId: 'ch_rawchg',
      customerId: null,
      externalCustomerId: null,
      amountCents: 5000,
      currency: 'usd',
      status: 'succeeded' as const,
      description: null,
      occurredAt: new Date('2026-04-15T12:00:00Z'),
      refundedAmountCents: 0,
    };
    await upsertExternalPayment(tenant.id, { ...base, raw: { note: 'a', seq: 1 } });
    const changed = await upsertExternalPayment(tenant.id, { ...base, raw: { note: 'b', seq: 1 } });
    expect(changed.action).toBe('versioned');

    const versions = await listPaymentVersions(tenant.id, 'stripe', 'ch_rawchg');
    expect(versions).toHaveLength(2);
  });

  it('rolls back the whole upsert atomically when the versioning insert fails', async () => {
    // SEQ10a: the upsert no longer issues its own BEGIN/COMMIT; it runs inside
    // withTenant's single transaction. To prove the check-then-write (close the
    // current row, then insert the new version) is atomic, force the INSERT to
    // violate the status CHECK constraint AFTER the close-UPDATE has run. The
    // whole withTenant transaction must roll back, leaving the original row as
    // the single current version.
    const tenant = await createTestTenant();
    const base = {
      externalVendor: 'stripe',
      externalId: 'ch_atomic',
      customerId: null,
      externalCustomerId: null,
      amountCents: 5000,
      currency: 'usd',
      description: null,
      occurredAt: new Date('2026-04-15T12:00:00Z'),
      refundedAmountCents: 0,
    };
    await upsertExternalPayment(tenant.id, { ...base, status: 'succeeded', raw: { v: 1 } });

    await expect(
      upsertExternalPayment(tenant.id, {
        ...base,
        // Invalid status: differs from 'succeeded' (so the current row is
        // closed first) and violates external_payments_status_check on INSERT.
        status: 'not_a_real_status' as PaymentStatus,
        raw: { v: 2 },
      }),
    ).rejects.toThrow();

    // The close-UPDATE was rolled back with the failed INSERT: the original row
    // is still current, and no dangling closed version was left behind.
    const current = mustBeDefined(
      await getExternalPaymentByExternalId(tenant.id, 'stripe', 'ch_atomic'),
    );
    expect(current.status).toBe('succeeded');
    expect(current.validUntil).toBeNull();

    const versions = await listPaymentVersions(tenant.id, 'stripe', 'ch_atomic');
    expect(versions).toHaveLength(1);
  });
});
