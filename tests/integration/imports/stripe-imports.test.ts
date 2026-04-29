// Stripe importer adapter tests. Uses the StripeClientFacade override
// so we don't instantiate the real SDK; signet vault primed with the
// connected account id. Tests verify customer + charge parsing, the
// stripeAccount option being passed on every call, status derivation
// from charge fields, and pagination cursor advance.

import type Stripe from 'stripe';
import { afterAll, describe, expect, it } from 'vitest';
import {
  StripeConnectImporter,
  parseStripeCharge,
  parseStripeCustomer,
} from '../../../src/adapters/imports/stripe-imports.js';
import type { StripeClientFacade } from '../../../src/adapters/imports/stripe-imports.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { getSignet } from '../../../src/signet/stub.js';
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

async function setupTenantWithStripe() {
  const tenant = await createTestTenant();
  await getSignet().put({
    tenantId: tenant.id,
    vendor: 'stripe',
    credentialKey: 'connected_account_id',
    value: 'acct_test123',
  });
  return tenant;
}

class FakeStripeClient implements StripeClientFacade {
  customerCalls: { params: Stripe.CustomerListParams; options: Stripe.RequestOptions }[] = [];
  chargeCalls: { params: Stripe.ChargeListParams; options: Stripe.RequestOptions }[] = [];
  customersResponse: Stripe.ApiList<Stripe.Customer>;
  chargesResponse: Stripe.ApiList<Stripe.Charge>;
  constructor(
    customers: readonly Partial<Stripe.Customer>[] = [],
    charges: readonly Partial<Stripe.Charge>[] = [],
    customersHasMore = false,
    chargesHasMore = false,
  ) {
    this.customersResponse = {
      object: 'list',
      data: customers as Stripe.Customer[],
      has_more: customersHasMore,
      url: '/v1/customers',
    };
    this.chargesResponse = {
      object: 'list',
      data: charges as Stripe.Charge[],
      has_more: chargesHasMore,
      url: '/v1/charges',
    };
  }
  async customersList(params: Stripe.CustomerListParams, options: Stripe.RequestOptions) {
    this.customerCalls.push({ params, options });
    return this.customersResponse;
  }
  async chargesList(params: Stripe.ChargeListParams, options: Stripe.RequestOptions) {
    this.chargeCalls.push({ params, options });
    return this.chargesResponse;
  }
}

describe('StripeConnectImporter.fetchCustomers', () => {
  it('parses customer fields and lowercases the email', async () => {
    const tenant = await setupTenantWithStripe();
    const fake = new FakeStripeClient([
      {
        id: 'cus_001',
        email: 'BOB@CUST.example',
        name: 'Bob Customer',
        phone: '+15550101',
        description: 'fix sink 2024',
        created: 1729000000,
      },
    ]);
    const importer = new StripeConnectImporter({
      secretKey: 'sk_test_x',
      signet: getSignet(),
      clientOverride: fake,
    });
    const result = await importer.fetchCustomers({ tenantId: tenant.id });
    expect(result.customers).toHaveLength(1);
    const c = mustBeDefined(result.customers[0]);
    expect(c.externalId).toBe('cus_001');
    expect(c.email).toBe('bob@cust.example');
    expect(c.name).toBe('Bob Customer');
    expect(c.phone).toBe('+15550101');
    expect(c.description).toBe('fix sink 2024');
    expect(c.metaCreatedAt).toBeInstanceOf(Date);
  });

  it('passes the stripeAccount option on every call', async () => {
    const tenant = await setupTenantWithStripe();
    const fake = new FakeStripeClient();
    const importer = new StripeConnectImporter({
      secretKey: 'sk_test_x',
      signet: getSignet(),
      clientOverride: fake,
    });
    await importer.fetchCustomers({ tenantId: tenant.id });
    expect(fake.customerCalls).toHaveLength(1);
    expect(fake.customerCalls[0]?.options.stripeAccount).toBe('acct_test123');
  });

  it('cursor advance: passes starting_after when given a cursor', async () => {
    const tenant = await setupTenantWithStripe();
    const fake = new FakeStripeClient();
    const importer = new StripeConnectImporter({
      secretKey: 'sk_test_x',
      signet: getSignet(),
      clientOverride: fake,
    });
    await importer.fetchCustomers({ tenantId: tenant.id, cursor: 'cus_prev' });
    expect(fake.customerCalls[0]?.params.starting_after).toBe('cus_prev');
  });

  it('reports hasMore + nextCursor when the page is followed by more', async () => {
    const tenant = await setupTenantWithStripe();
    const fake = new FakeStripeClient(
      [{ id: 'cus_a' }, { id: 'cus_b' }, { id: 'cus_c' }],
      [],
      true,
      false,
    );
    const importer = new StripeConnectImporter({
      secretKey: 'sk_test_x',
      signet: getSignet(),
      clientOverride: fake,
    });
    const result = await importer.fetchCustomers({ tenantId: tenant.id });
    expect(result.hasMore).toBe(true);
    expect(result.nextCursor).toBe('cus_c'); // last record's id
  });

  it('throws when connected_account_id is missing', async () => {
    const tenant = await createTestTenant();
    const importer = new StripeConnectImporter({
      secretKey: 'sk_test_x',
      signet: getSignet(),
      clientOverride: new FakeStripeClient(),
    });
    await expect(importer.fetchCustomers({ tenantId: tenant.id })).rejects.toThrow(
      /connected_account_id/,
    );
  });
});

describe('StripeConnectImporter.fetchPayments', () => {
  it('parses charge amount, currency, status, customer, and timestamp', async () => {
    const tenant = await setupTenantWithStripe();
    const fake = new FakeStripeClient(
      [],
      [
        {
          id: 'ch_001',
          amount: 15000,
          amount_refunded: 0,
          currency: 'usd',
          customer: 'cus_001',
          description: 'Plumbing visit',
          status: 'succeeded',
          refunded: false,
          created: 1729000000,
        },
      ],
    );
    const importer = new StripeConnectImporter({
      secretKey: 'sk_test_x',
      signet: getSignet(),
      clientOverride: fake,
    });
    const result = await importer.fetchPayments({ tenantId: tenant.id });
    expect(result.payments).toHaveLength(1);
    const p = mustBeDefined(result.payments[0]);
    expect(p.externalId).toBe('ch_001');
    expect(p.externalCustomerId).toBe('cus_001');
    expect(p.amountCents).toBe(15000);
    expect(p.currency).toBe('usd');
    expect(p.status).toBe('succeeded');
    expect(p.description).toBe('Plumbing visit');
    expect(p.occurredAt.getTime()).toBe(1729000000 * 1000);
  });

  it('derives partially_refunded when amount_refunded > 0 and < amount', () => {
    const p = parseStripeCharge({
      id: 'ch_part',
      amount: 20000,
      amount_refunded: 5000,
      currency: 'usd',
      status: 'succeeded',
      refunded: false,
      created: 1700000000,
    } as Stripe.Charge);
    expect(p.status).toBe('partially_refunded');
    expect(p.refundedAmountCents).toBe(5000);
  });

  it('derives refunded when refunded=true', () => {
    const p = parseStripeCharge({
      id: 'ch_ref',
      amount: 20000,
      amount_refunded: 20000,
      currency: 'usd',
      status: 'succeeded',
      refunded: true,
      created: 1700000000,
    } as Stripe.Charge);
    expect(p.status).toBe('refunded');
  });

  it('derives failed/pending statuses verbatim from the charge.status field', () => {
    expect(
      parseStripeCharge({
        id: 'ch_f',
        amount: 100,
        amount_refunded: 0,
        currency: 'usd',
        status: 'failed',
        refunded: false,
        created: 1,
      } as Stripe.Charge).status,
    ).toBe('failed');
    expect(
      parseStripeCharge({
        id: 'ch_p',
        amount: 100,
        amount_refunded: 0,
        currency: 'usd',
        status: 'pending',
        refunded: false,
        created: 1,
      } as Stripe.Charge).status,
    ).toBe('pending');
  });

  it('handles a customer that comes back as an object reference rather than a string id', () => {
    const p = parseStripeCharge({
      id: 'ch_obj',
      amount: 100,
      amount_refunded: 0,
      currency: 'usd',
      status: 'succeeded',
      refunded: false,
      created: 1700000000,
      customer: { id: 'cus_expanded' } as Stripe.Customer,
    } as Stripe.Charge);
    expect(p.externalCustomerId).toBe('cus_expanded');
  });
});

describe('parseStripeCustomer', () => {
  it('preserves a trimmed raw snapshot for audit', () => {
    const c = parseStripeCustomer({
      id: 'cus_audit',
      email: 'audit@example.com',
      name: null,
      phone: null,
      description: null,
      created: 1700000000,
      metadata: { internal_ref: 'X-42' },
    } as unknown as Stripe.Customer);
    expect(c.raw).toMatchObject({
      id: 'cus_audit',
      email: 'audit@example.com',
      metadata: { internal_ref: 'X-42' },
    });
  });
});
