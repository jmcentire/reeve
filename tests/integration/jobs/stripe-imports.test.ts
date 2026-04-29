// Stripe ingestion jobs end-to-end with stub importers + real Postgres.
// Pins down: customer dedup, payment customer-link, dangling-payment
// back-fill on later customer import, idempotent re-runs (no version
// churn), tenant isolation.

import { afterAll, describe, expect, it } from 'vitest';
import type {
  FetchStripeCustomersArgs,
  FetchStripeCustomersResult,
  FetchStripePaymentsArgs,
  FetchStripePaymentsResult,
  StripeCustomer,
  StripeImporter,
  StripePayment,
} from '../../../src/adapters/imports/stripe-imports-interface.js';
import { importStripeCustomers } from '../../../src/jobs/stripe-customer-import.js';
import { importStripePayments } from '../../../src/jobs/stripe-payment-import.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import {
  findCustomerByEmail,
  findOrCreateCustomerByEmail,
} from '../../../src/persistence/customer-emails.js';
import {
  getExternalPaymentByExternalId,
  listPaymentVersions,
  listPaymentsForCustomer,
} from '../../../src/persistence/external-payments.js';
import { findImportedRecord } from '../../../src/persistence/imported-records.js';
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

class StaticStripeImporter implements StripeImporter {
  private custCall = 0;
  private payCall = 0;
  constructor(
    private readonly customerPages: readonly StripeCustomer[][] = [],
    private readonly paymentPages: readonly StripePayment[][] = [],
  ) {}
  async fetchCustomers(_args: FetchStripeCustomersArgs): Promise<FetchStripeCustomersResult> {
    const page = this.customerPages[this.custCall] ?? [];
    this.custCall += 1;
    return {
      customers: page,
      nextCursor: this.custCall < this.customerPages.length ? `cursor-${this.custCall}` : null,
      hasMore: this.custCall < this.customerPages.length,
    };
  }
  async fetchPayments(_args: FetchStripePaymentsArgs): Promise<FetchStripePaymentsResult> {
    const page = this.paymentPages[this.payCall] ?? [];
    this.payCall += 1;
    return {
      payments: page,
      nextCursor: this.payCall < this.paymentPages.length ? `cursor-${this.payCall}` : null,
      hasMore: this.payCall < this.paymentPages.length,
    };
  }
}

function buildCustomer(
  overrides: Partial<StripeCustomer> & Pick<StripeCustomer, 'externalId'>,
): StripeCustomer {
  return {
    email: null,
    name: null,
    phone: null,
    description: null,
    metaCreatedAt: null,
    raw: {},
    ...overrides,
  };
}

function buildPayment(
  overrides: Partial<StripePayment> & Pick<StripePayment, 'externalId'>,
): StripePayment {
  return {
    externalCustomerId: null,
    amountCents: 0,
    currency: 'usd',
    status: 'succeeded',
    description: null,
    occurredAt: new Date('2026-04-15T12:00:00Z'),
    refundedAmountCents: 0,
    raw: {},
    ...overrides,
  };
}

describe('importStripeCustomers', () => {
  it('creates a new reeve customer for a fresh email', async () => {
    const tenant = await createTestTenant();
    const importer = new StaticStripeImporter([
      [buildCustomer({ externalId: 'cus_1', email: 'bob@cust.example', name: 'Bob' })],
    ]);
    const result = await importStripeCustomers({ tenantId: tenant.id, importer });
    expect(result.fetched).toBe(1);
    expect(result.created).toBe(1);
    expect(result.skippedAlreadyImported).toBe(0);

    const customer = mustBeDefined(await findCustomerByEmail(tenant.id, 'bob@cust.example'));
    const mapping = mustBeDefined(
      await findImportedRecord(tenant.id, 'stripe', 'customer', 'cus_1'),
    );
    expect(mapping.internalId).toBe(customer.customerId);
  });

  it('links to an existing reeve customer (cross-source dedup with QBO via email)', async () => {
    const tenant = await createTestTenant();
    // Reeve already has Bob from a prior QBO import.
    const existing = await findOrCreateCustomerByEmail(
      tenant.id,
      'bob@cust.example',
      'Bob (from QBO)',
    );
    const importer = new StaticStripeImporter([
      [buildCustomer({ externalId: 'cus_dup', email: 'bob@cust.example', name: 'Bob (Stripe)' })],
    ]);
    const result = await importStripeCustomers({ tenantId: tenant.id, importer });
    expect(result.created).toBe(0);
    expect(result.linked).toBe(1);

    const mapping = mustBeDefined(
      await findImportedRecord(tenant.id, 'stripe', 'customer', 'cus_dup'),
    );
    expect(mapping.internalId).toBe(existing.customerId);
  });

  it('is idempotent on re-imports of the same Stripe customer id', async () => {
    const tenant = await createTestTenant();
    const importer = new StaticStripeImporter([
      [buildCustomer({ externalId: 'cus_idem', email: 'idem@cust.example' })],
    ]);
    await importStripeCustomers({ tenantId: tenant.id, importer });
    const importer2 = new StaticStripeImporter([
      [buildCustomer({ externalId: 'cus_idem', email: 'idem@cust.example' })],
    ]);
    const second = await importStripeCustomers({ tenantId: tenant.id, importer: importer2 });
    expect(second.skippedAlreadyImported).toBe(1);
  });

  it('back-fills payments that arrived before the customer was imported', async () => {
    const tenant = await createTestTenant();
    // Payment arrives first, customer-less.
    await importStripePayments({
      tenantId: tenant.id,
      importer: new StaticStripeImporter(
        [],
        [
          [
            buildPayment({
              externalId: 'ch_orphan',
              externalCustomerId: 'cus_late',
              amountCents: 25000,
            }),
          ],
        ],
      ),
    });
    const before = mustBeDefined(
      await getExternalPaymentByExternalId(tenant.id, 'stripe', 'ch_orphan'),
    );
    expect(before.customerId).toBeNull();
    expect(before.externalCustomerId).toBe('cus_late');

    // Now the Stripe customer comes in. The customer-import handler
    // calls backfillPaymentCustomerLinks under the hood.
    const result = await importStripeCustomers({
      tenantId: tenant.id,
      importer: new StaticStripeImporter([
        [buildCustomer({ externalId: 'cus_late', email: 'late@cust.example' })],
      ]),
    });
    expect(result.paymentsBackfilled).toBe(1);

    const after = mustBeDefined(
      await getExternalPaymentByExternalId(tenant.id, 'stripe', 'ch_orphan'),
    );
    expect(after.customerId).not.toBeNull();
  });
});

describe('importStripePayments', () => {
  it('inserts a payment and links it to a previously-imported customer', async () => {
    const tenant = await createTestTenant();
    // Customer first.
    await importStripeCustomers({
      tenantId: tenant.id,
      importer: new StaticStripeImporter([
        [buildCustomer({ externalId: 'cus_42', email: 'forty-two@cust.example' })],
      ]),
    });
    // Payment that references that customer.
    const result = await importStripePayments({
      tenantId: tenant.id,
      importer: new StaticStripeImporter(
        [],
        [
          [
            buildPayment({
              externalId: 'ch_42a',
              externalCustomerId: 'cus_42',
              amountCents: 12500,
              status: 'succeeded',
            }),
          ],
        ],
      ),
    });
    expect(result.fetched).toBe(1);
    expect(result.inserted).toBe(1);
    expect(result.customerLinksFound).toBe(1);

    const stored = mustBeDefined(
      await getExternalPaymentByExternalId(tenant.id, 'stripe', 'ch_42a'),
    );
    expect(stored.customerId).not.toBeNull();
  });

  it('reports unchanged on identical re-imports (no version churn)', async () => {
    const tenant = await createTestTenant();
    const payment = buildPayment({
      externalId: 'ch_stable',
      amountCents: 10000,
      status: 'succeeded',
    });
    await importStripePayments({
      tenantId: tenant.id,
      importer: new StaticStripeImporter([], [[payment]]),
    });
    const second = await importStripePayments({
      tenantId: tenant.id,
      importer: new StaticStripeImporter([], [[payment]]),
    });
    expect(second.unchanged).toBe(1);
    expect(second.inserted).toBe(0);

    const versions = await listPaymentVersions(tenant.id, 'stripe', 'ch_stable');
    expect(versions).toHaveLength(1);
  });

  it('versions on status change (succeeded → refunded)', async () => {
    const tenant = await createTestTenant();
    await importStripePayments({
      tenantId: tenant.id,
      importer: new StaticStripeImporter(
        [],
        [
          [
            buildPayment({
              externalId: 'ch_v',
              amountCents: 10000,
              status: 'succeeded',
            }),
          ],
        ],
      ),
    });
    const v2 = await importStripePayments({
      tenantId: tenant.id,
      importer: new StaticStripeImporter(
        [],
        [
          [
            buildPayment({
              externalId: 'ch_v',
              amountCents: 10000,
              status: 'refunded',
              refundedAmountCents: 10000,
            }),
          ],
        ],
      ),
    });
    expect(v2.versioned).toBe(1);
    expect(v2.unchanged).toBe(0);

    const versions = await listPaymentVersions(tenant.id, 'stripe', 'ch_v');
    expect(versions).toHaveLength(2);
  });

  it('records the (stripe, invoice) ledger mapping for every imported charge', async () => {
    const tenant = await createTestTenant();
    await importStripePayments({
      tenantId: tenant.id,
      importer: new StaticStripeImporter(
        [],
        [[buildPayment({ externalId: 'ch_ledger', amountCents: 5000 })]],
      ),
    });
    const mapping = mustBeDefined(
      await findImportedRecord(tenant.id, 'stripe', 'invoice', 'ch_ledger'),
    );
    expect(mapping.internalType).toBe('booking');
    expect(mapping.internalId).toBeTruthy();
  });

  it('listPaymentsForCustomer returns Stripe payments for a customer (used by pricing-model)', async () => {
    const tenant = await createTestTenant();
    await importStripeCustomers({
      tenantId: tenant.id,
      importer: new StaticStripeImporter([
        [buildCustomer({ externalId: 'cus_ph', email: 'pricing@cust.example' })],
      ]),
    });
    const customer = mustBeDefined(await findCustomerByEmail(tenant.id, 'pricing@cust.example'));
    await importStripePayments({
      tenantId: tenant.id,
      importer: new StaticStripeImporter(
        [],
        [
          [
            buildPayment({ externalId: 'ch_p1', externalCustomerId: 'cus_ph', amountCents: 10000 }),
            buildPayment({ externalId: 'ch_p2', externalCustomerId: 'cus_ph', amountCents: 20000 }),
          ],
        ],
      ),
    });
    const payments = await listPaymentsForCustomer(tenant.id, customer.customerId);
    expect(payments).toHaveLength(2);
    expect(payments.map((p) => p.amountCents).sort((a, b) => a - b)).toEqual([10000, 20000]);
  });

  it('isolates payments across tenants', async () => {
    const tenantA = await createTestTenant('a');
    const tenantB = await createTestTenant('b');
    await importStripePayments({
      tenantId: tenantA.id,
      importer: new StaticStripeImporter(
        [],
        [[buildPayment({ externalId: 'ch_iso', amountCents: 100 })]],
      ),
    });
    const fromB = await getExternalPaymentByExternalId(tenantB.id, 'stripe', 'ch_iso');
    expect(fromB).toBeNull();
  });
});
