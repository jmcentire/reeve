// External invoice persistence: header upsert, line replacement on
// re-upsert, customer-link backfill, RLS isolation.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { findOrCreateCustomerByEmail } from '../../../src/persistence/customer-emails.js';
import {
  backfillInvoiceCustomerLinks,
  getExternalInvoiceByExternalId,
  listInvoiceLines,
  upsertExternalInvoice,
} from '../../../src/persistence/external-invoices.js';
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

describe('external_invoices persistence', () => {
  it('inserts an invoice with line items and returns action="inserted"', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'bob@cust.example');

    const result = await upsertExternalInvoice(tenant.id, {
      externalVendor: 'qbo',
      externalId: '101',
      docNumber: 'INV-001',
      customerId: customer.customerId,
      externalCustomerId: '42',
      txnDate: '2026-04-15',
      dueDate: '2026-05-15',
      totalCents: 45000,
      balanceCents: 0,
      status: 'paid',
      vendorUpdatedAt: new Date('2026-04-15T12:00:00Z'),
      raw: { Id: '101' },
      lines: [
        {
          lineNumber: 1,
          externalItemId: 'svc-1',
          externalItemName: 'Plumbing labor',
          description: 'Sink repair',
          quantity: 2,
          unitPriceCents: 15000,
          amountCents: 30000,
          serviceDate: '2026-04-14',
        },
        {
          lineNumber: 2,
          externalItemId: 'mat-7',
          externalItemName: 'Faucet replacement',
          description: 'Faucet',
          quantity: 1,
          unitPriceCents: 15000,
          amountCents: 15000,
          serviceDate: null,
        },
      ],
    });

    expect(result.action).toBe('inserted');
    expect(result.lineCount).toBe(2);
    expect(result.invoice.totalCents).toBe(45000);

    const fetched = mustBeDefined(await getExternalInvoiceByExternalId(tenant.id, 'qbo', '101'));
    expect(fetched.docNumber).toBe('INV-001');
    expect(fetched.customerId).toBe(customer.customerId);
    expect(fetched.totalCents).toBe(45000);

    const lines = await listInvoiceLines(tenant.id, fetched.id);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      lineNumber: 1,
      externalItemName: 'Plumbing labor',
      quantity: 2,
      unitPriceCents: 15000,
    });
  });

  it('upserts on (vendor, external_id) and replaces lines wholesale', async () => {
    const tenant = await createTestTenant();
    await upsertExternalInvoice(tenant.id, {
      externalVendor: 'qbo',
      externalId: '200',
      docNumber: 'INV-200',
      customerId: null,
      externalCustomerId: null,
      txnDate: null,
      dueDate: null,
      totalCents: 30000,
      balanceCents: 30000,
      status: 'unpaid',
      vendorUpdatedAt: null,
      raw: {},
      lines: [
        {
          lineNumber: 1,
          externalItemId: 'a',
          externalItemName: 'A',
          description: null,
          quantity: 1,
          unitPriceCents: 10000,
          amountCents: 10000,
          serviceDate: null,
        },
        {
          lineNumber: 2,
          externalItemId: 'b',
          externalItemName: 'B',
          description: null,
          quantity: 2,
          unitPriceCents: 10000,
          amountCents: 20000,
          serviceDate: null,
        },
      ],
    });

    // Re-upsert with a single line (operator deleted line 2 in QBO);
    // the second line should be gone, not orphaned.
    const second = await upsertExternalInvoice(tenant.id, {
      externalVendor: 'qbo',
      externalId: '200',
      docNumber: 'INV-200',
      customerId: null,
      externalCustomerId: null,
      txnDate: null,
      dueDate: null,
      totalCents: 10000,
      balanceCents: 10000,
      status: 'unpaid',
      vendorUpdatedAt: null,
      raw: {},
      lines: [
        {
          lineNumber: 1,
          externalItemId: 'a',
          externalItemName: 'A',
          description: null,
          quantity: 1,
          unitPriceCents: 10000,
          amountCents: 10000,
          serviceDate: null,
        },
      ],
    });
    expect(second.action).toBe('updated');
    expect(second.lineCount).toBe(1);

    const lines = await listInvoiceLines(tenant.id, second.invoice.id);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.lineNumber).toBe(1);
  });

  it('backfillInvoiceCustomerLinks links unlinked invoices to a newly-imported customer', async () => {
    const tenant = await createTestTenant();
    // Insert two invoices for the same QBO customer, both unlinked.
    await upsertExternalInvoice(tenant.id, {
      externalVendor: 'qbo',
      externalId: '300',
      docNumber: null,
      customerId: null,
      externalCustomerId: '999',
      txnDate: null,
      dueDate: null,
      totalCents: 1000,
      balanceCents: 0,
      status: 'paid',
      vendorUpdatedAt: null,
      raw: {},
      lines: [],
    });
    await upsertExternalInvoice(tenant.id, {
      externalVendor: 'qbo',
      externalId: '301',
      docNumber: null,
      customerId: null,
      externalCustomerId: '999',
      txnDate: null,
      dueDate: null,
      totalCents: 2000,
      balanceCents: 0,
      status: 'paid',
      vendorUpdatedAt: null,
      raw: {},
      lines: [],
    });
    // And an invoice for a DIFFERENT QBO customer that should NOT be touched.
    await upsertExternalInvoice(tenant.id, {
      externalVendor: 'qbo',
      externalId: '302',
      docNumber: null,
      customerId: null,
      externalCustomerId: '888',
      txnDate: null,
      dueDate: null,
      totalCents: 1000,
      balanceCents: 0,
      status: 'paid',
      vendorUpdatedAt: null,
      raw: {},
      lines: [],
    });

    const customer = await findOrCreateCustomerByEmail(tenant.id, 'late@cust.example');
    const linked = await backfillInvoiceCustomerLinks(tenant.id, 'qbo', '999', customer.customerId);
    expect(linked).toBe(2);

    const inv300 = mustBeDefined(await getExternalInvoiceByExternalId(tenant.id, 'qbo', '300'));
    const inv302 = mustBeDefined(await getExternalInvoiceByExternalId(tenant.id, 'qbo', '302'));
    expect(inv300.customerId).toBe(customer.customerId);
    expect(inv302.customerId).toBeNull();
  });

  it('isolates invoices across tenants (RLS)', async () => {
    const tenantA = await createTestTenant('a');
    const tenantB = await createTestTenant('b');
    await upsertExternalInvoice(tenantA.id, {
      externalVendor: 'qbo',
      externalId: '500',
      docNumber: 'A',
      customerId: null,
      externalCustomerId: null,
      txnDate: null,
      dueDate: null,
      totalCents: 100,
      balanceCents: 0,
      status: 'paid',
      vendorUpdatedAt: null,
      raw: {},
      lines: [],
    });
    const fromB = await getExternalInvoiceByExternalId(tenantB.id, 'qbo', '500');
    expect(fromB).toBeNull();
  });
});
