// Regression test for the bitemporal revenue overcount (DeepSec SEQ7).
//
// external_payments is versioned: a material change closes the current
// row (valid_until := now()) and inserts a new current row. revenueSummary
// must count ONLY the currently-valid version of each payment. Before the
// fix it summed across ALL versions, double-counting every payment that
// had ever been amended (a refund landing, an amount correction, etc.).
//
// This test seeds one payment, versions it, and asserts the summary
// reflects a single current payment — not the sum of both versions.

import { afterAll, describe, expect, it } from 'vitest';
import { revenueSummary } from '../../../src/persistence/analyst-projections.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import {
  listPaymentVersions,
  upsertExternalPayment,
} from '../../../src/persistence/external-payments.js';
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

describe('revenueSummary bitemporal correctness', () => {
  it('counts only the current version after a payment is versioned', async () => {
    const tenant = await createTestTenant();
    const occurredAt = new Date();

    // v1: succeeded, no refund, EUR.
    const inserted = await upsertExternalPayment(tenant.id, {
      externalVendor: 'stripe',
      externalId: 'pi_ver',
      customerId: null,
      externalCustomerId: null,
      amountCents: 10_000,
      currency: 'EUR',
      status: 'succeeded',
      description: null,
      occurredAt,
      refundedAmountCents: 0,
      raw: { v: 1 },
    });
    expect(inserted.action).toBe('inserted');

    // v2: a partial refund lands and the reporting currency is corrected to
    // USD. This closes v1 (valid_until set) and inserts v2 as current.
    const versioned = await upsertExternalPayment(tenant.id, {
      externalVendor: 'stripe',
      externalId: 'pi_ver',
      customerId: null,
      externalCustomerId: null,
      amountCents: 10_000,
      currency: 'USD',
      status: 'succeeded',
      description: null,
      occurredAt,
      refundedAmountCents: 2_000,
      raw: { v: 2 },
    });
    expect(versioned.action).toBe('versioned');

    // Confirm the bitemporal setup: one closed version, one current version.
    const versions = await listPaymentVersions(tenant.id, 'stripe', 'pi_ver');
    expect(versions).toHaveLength(2);
    expect(versions.filter((v) => v.validUntil === null)).toHaveLength(1);
    expect(versions.filter((v) => v.validUntil !== null)).toHaveLength(1);

    const summary = await revenueSummary(tenant.id, 30);
    // Current-only: one succeeded payment of 10_000 with a 2_000 refund.
    // The pre-fix query would have reported gross 20_000 / count 2.
    expect(summary.grossCents).toBe(10_000);
    expect(summary.paymentCount).toBe(1);
    expect(summary.refundedCents).toBe(2_000);
    expect(summary.netCents).toBe(8_000);
    // Currency reflects the current version, not the closed one.
    expect(summary.currency).toBe('USD');
  });

  it('does not double-count across a status-change version chain', async () => {
    const tenant = await createTestTenant();
    const occurredAt = new Date();

    await upsertExternalPayment(tenant.id, {
      externalVendor: 'stripe',
      externalId: 'pi_chain',
      customerId: null,
      externalCustomerId: null,
      amountCents: 30_000,
      currency: 'USD',
      status: 'succeeded',
      description: null,
      occurredAt,
      refundedAmountCents: 0,
      raw: { v: 1 },
    });
    // succeeded -> fully refunded. The refunded row is NOT 'succeeded', so
    // it drops out of the gross/count filters entirely; only the closed
    // succeeded version would have contributed under the old query.
    await upsertExternalPayment(tenant.id, {
      externalVendor: 'stripe',
      externalId: 'pi_chain',
      customerId: null,
      externalCustomerId: null,
      amountCents: 30_000,
      currency: 'USD',
      status: 'refunded',
      description: null,
      occurredAt,
      refundedAmountCents: 30_000,
      raw: { v: 2 },
    });

    const summary = await revenueSummary(tenant.id, 30);
    // Current version is 'refunded' → zero gross, zero succeeded count.
    expect(summary.grossCents).toBe(0);
    expect(summary.paymentCount).toBe(0);
    // Refund is reported off the current version.
    expect(summary.refundedCents).toBe(30_000);
    expect(summary.netCents).toBe(-30_000);
  });
});
