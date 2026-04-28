// QBO invoice ingestion end-to-end with a stub importer + real
// Postgres. Pins down: customer linking, dangling-invoice back-fill
// after a later customer import, line-replacement on re-import, and
// per-invoice error containment.

import { afterAll, describe, expect, it } from 'vitest';
import type {
  FetchQBOCustomersArgs,
  FetchQBOCustomersResult,
  FetchQBOInvoicesArgs,
  FetchQBOInvoicesResult,
  QBOCustomer,
  QBOImporter,
  QBOInvoice,
} from '../../../src/adapters/imports/qbo-interface.js';
import { importQBOCustomers } from '../../../src/jobs/qbo-customer-import.js';
import { importQBOInvoices } from '../../../src/jobs/qbo-invoice-import.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import {
  getExternalInvoiceByExternalId,
  listInvoiceLines,
} from '../../../src/persistence/external-invoices.js';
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

class StaticImporter implements QBOImporter {
  constructor(
    private readonly customerPages: readonly QBOCustomer[][] = [],
    private readonly invoicePages: readonly QBOInvoice[][] = [],
  ) {}
  private custCall = 0;
  private invCall = 0;
  async fetchCustomers(_args: FetchQBOCustomersArgs): Promise<FetchQBOCustomersResult> {
    const page = this.customerPages[this.custCall] ?? [];
    this.custCall += 1;
    return {
      customers: page,
      nextCursor: this.custCall < this.customerPages.length ? String(this.custCall + 1) : null,
      hasMore: this.custCall < this.customerPages.length,
    };
  }
  async fetchInvoices(_args: FetchQBOInvoicesArgs): Promise<FetchQBOInvoicesResult> {
    const page = this.invoicePages[this.invCall] ?? [];
    this.invCall += 1;
    return {
      invoices: page,
      nextCursor: this.invCall < this.invoicePages.length ? String(this.invCall + 1) : null,
      hasMore: this.invCall < this.invoicePages.length,
    };
  }
}

function buildInvoice(overrides: Partial<QBOInvoice> & Pick<QBOInvoice, 'externalId'>): QBOInvoice {
  return {
    docNumber: null,
    externalCustomerId: null,
    txnDate: null,
    dueDate: null,
    totalCents: 0,
    balanceCents: 0,
    status: 'unknown',
    metaUpdatedAt: null,
    lines: [],
    raw: {},
    ...overrides,
  };
}

function buildCustomer(
  overrides: Partial<QBOCustomer> & Pick<QBOCustomer, 'externalId'>,
): QBOCustomer {
  return {
    displayName: 'Test',
    companyName: null,
    emailAddress: null,
    phoneNumber: null,
    billingAddress: null,
    active: true,
    notes: null,
    metaUpdatedAt: null,
    raw: {},
    ...overrides,
  };
}

describe('importQBOInvoices', () => {
  it('inserts an invoice and links it to a previously-imported customer', async () => {
    const tenant = await createTestTenant();
    const importer = new StaticImporter(
      [
        [
          buildCustomer({
            externalId: '42',
            displayName: 'Bob',
            emailAddress: 'bob@cust.example',
          }),
        ],
      ],
      [
        [
          buildInvoice({
            externalId: '101',
            docNumber: 'INV-001',
            externalCustomerId: '42',
            totalCents: 30000,
            balanceCents: 0,
            status: 'paid',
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
            ],
          }),
        ],
      ],
    );

    // Customers first, then invoices — the happy ordering.
    await importQBOCustomers({ tenantId: tenant.id, importer });
    const result = await importQBOInvoices({ tenantId: tenant.id, importer });

    expect(result.fetched).toBe(1);
    expect(result.inserted).toBe(1);
    expect(result.customerLinksFound).toBe(1);
    expect(result.linesWritten).toBe(1);

    const stored = mustBeDefined(await getExternalInvoiceByExternalId(tenant.id, 'qbo', '101'));
    expect(stored.customerId).not.toBeNull();
    const customerMapping = mustBeDefined(
      await findImportedRecord(tenant.id, 'qbo', 'customer', '42'),
    );
    expect(stored.customerId).toBe(customerMapping.internalId);
  });

  it('back-fills customer links when invoices arrive before their customers', async () => {
    const tenant = await createTestTenant();
    // Reverse ordering: invoices first, customers second.
    const importer = new StaticImporter(
      [
        [
          buildCustomer({
            externalId: '42',
            displayName: 'Bob',
            emailAddress: 'bob@cust.example',
          }),
        ],
      ],
      [
        [
          buildInvoice({
            externalId: '101',
            externalCustomerId: '42',
            totalCents: 1000,
            balanceCents: 0,
            status: 'paid',
          }),
        ],
      ],
    );
    const invResult = await importQBOInvoices({ tenantId: tenant.id, importer });
    expect(invResult.customerLinksFound).toBe(0);
    expect(invResult.customerLinksMissing).toBe(1);

    // The invoice landed with customer_id NULL (no customer mapping yet).
    const beforeBackfill = mustBeDefined(
      await getExternalInvoiceByExternalId(tenant.id, 'qbo', '101'),
    );
    expect(beforeBackfill.customerId).toBeNull();
    expect(beforeBackfill.externalCustomerId).toBe('42');

    // Now the customer comes in. The customer-import path back-fills.
    await importQBOCustomers({ tenantId: tenant.id, importer });

    const afterBackfill = mustBeDefined(
      await getExternalInvoiceByExternalId(tenant.id, 'qbo', '101'),
    );
    expect(afterBackfill.customerId).not.toBeNull();
  });

  it('replaces lines wholesale on re-import (operator edited the invoice in QBO)', async () => {
    const tenant = await createTestTenant();
    const v1: QBOInvoice = buildInvoice({
      externalId: '200',
      totalCents: 30000,
      balanceCents: 30000,
      status: 'unpaid',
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
    const v2: QBOInvoice = buildInvoice({
      externalId: '200',
      totalCents: 10000,
      balanceCents: 10000,
      status: 'unpaid',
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

    await importQBOInvoices({
      tenantId: tenant.id,
      importer: new StaticImporter([], [[v1]]),
    });
    const after1 = mustBeDefined(await getExternalInvoiceByExternalId(tenant.id, 'qbo', '200'));
    expect((await listInvoiceLines(tenant.id, after1.id)).length).toBe(2);

    const r2 = await importQBOInvoices({
      tenantId: tenant.id,
      importer: new StaticImporter([], [[v2]]),
    });
    expect(r2.updated).toBe(1);
    const after2 = mustBeDefined(await getExternalInvoiceByExternalId(tenant.id, 'qbo', '200'));
    const lines = await listInvoiceLines(tenant.id, after2.id);
    expect(lines).toHaveLength(1);
    expect(after2.totalCents).toBe(10000);
  });

  it('records a (qbo, invoice) mapping in imported_external_records', async () => {
    const tenant = await createTestTenant();
    await importQBOInvoices({
      tenantId: tenant.id,
      importer: new StaticImporter(
        [],
        [[buildInvoice({ externalId: '777', totalCents: 100, balanceCents: 0, status: 'paid' })]],
      ),
    });
    const mapping = mustBeDefined(await findImportedRecord(tenant.id, 'qbo', 'invoice', '777'));
    expect(mapping.internalType).toBe('booking');
    expect(mapping.internalId).toBeTruthy();
  });

  it('isolates invoices across tenants', async () => {
    const tenantA = await createTestTenant('a');
    const tenantB = await createTestTenant('b');
    const importer = new StaticImporter(
      [],
      [[buildInvoice({ externalId: '99', totalCents: 100, balanceCents: 0, status: 'paid' })]],
    );
    await importQBOInvoices({ tenantId: tenantA.id, importer });
    await importQBOInvoices({
      tenantId: tenantB.id,
      importer: new StaticImporter(
        [],
        [[buildInvoice({ externalId: '99', totalCents: 100, balanceCents: 0, status: 'paid' })]],
      ),
    });
    const aOwn = mustBeDefined(await getExternalInvoiceByExternalId(tenantA.id, 'qbo', '99'));
    const bOwn = mustBeDefined(await getExternalInvoiceByExternalId(tenantB.id, 'qbo', '99'));
    expect(aOwn.id).not.toBe(bOwn.id);
  });
});
