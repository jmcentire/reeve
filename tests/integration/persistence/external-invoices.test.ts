// External invoice persistence: header upsert, line replacement on
// re-upsert, customer-link backfill, RLS isolation.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { findOrCreateCustomerByEmail } from '../../../src/persistence/customer-emails.js';
import {
  type InvoiceStatus,
  backfillInvoiceCustomerLinks,
  getExternalInvoiceByExternalId,
  listInvoiceHeaderVersions,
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

  it('a re-import that drops a line closes the old version (current view) but preserves history', async () => {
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

    // Operator deleted line 2 in QBO and we re-imported. Current view
    // shows only line 1; the closed line 2 is still in the table for
    // history (additive-only).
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

    const current = await listInvoiceLines(tenant.id, second.invoice.id);
    expect(current).toHaveLength(1);
    expect(current[0]?.lineNumber).toBe(1);

    // History view: dropped line 2 still on file.
    const all = await listInvoiceLines(tenant.id, second.invoice.id, { version: 'all' });
    expect(all).toHaveLength(2);
    expect(all.map((l) => l.lineNumber).sort()).toEqual([1, 2]);
  });

  it('versions a line in-place when its content changes', async () => {
    const tenant = await createTestTenant();
    const r1 = await upsertExternalInvoice(tenant.id, {
      externalVendor: 'qbo',
      externalId: '210',
      docNumber: null,
      customerId: null,
      externalCustomerId: null,
      txnDate: null,
      dueDate: null,
      totalCents: 10000,
      balanceCents: 0,
      status: 'paid',
      vendorUpdatedAt: null,
      raw: {},
      lines: [
        {
          lineNumber: 1,
          externalItemId: 'svc',
          externalItemName: 'Svc',
          description: null,
          quantity: 1,
          unitPriceCents: 10000,
          amountCents: 10000,
          serviceDate: null,
        },
      ],
    });
    // Operator bumped the unit price from $100 to $150.
    await upsertExternalInvoice(tenant.id, {
      externalVendor: 'qbo',
      externalId: '210',
      docNumber: null,
      customerId: null,
      externalCustomerId: null,
      txnDate: null,
      dueDate: null,
      totalCents: 15000,
      balanceCents: 0,
      status: 'paid',
      vendorUpdatedAt: null,
      raw: {},
      lines: [
        {
          lineNumber: 1,
          externalItemId: 'svc',
          externalItemName: 'Svc',
          description: null,
          quantity: 1,
          unitPriceCents: 15000,
          amountCents: 15000,
          serviceDate: null,
        },
      ],
    });

    const current = await listInvoiceLines(tenant.id, r1.invoice.id);
    expect(current).toHaveLength(1);
    expect(current[0]?.unitPriceCents).toBe(15000);

    const all = await listInvoiceLines(tenant.id, r1.invoice.id, { version: 'all' });
    expect(all).toHaveLength(2);
    const prices = all.map((l) => l.unitPriceCents).sort((a, b) => (a ?? 0) - (b ?? 0));
    expect(prices).toEqual([10000, 15000]);
  });

  it('idempotent on identical re-imports: no new line versions are created', async () => {
    const tenant = await createTestTenant();
    const args = {
      externalVendor: 'qbo',
      externalId: '220',
      docNumber: null,
      customerId: null,
      externalCustomerId: null,
      txnDate: null,
      dueDate: null,
      totalCents: 10000,
      balanceCents: 0,
      status: 'paid' as const,
      vendorUpdatedAt: null,
      raw: {},
      lines: [
        {
          lineNumber: 1,
          externalItemId: 'svc',
          externalItemName: 'Svc',
          description: null,
          quantity: 1,
          unitPriceCents: 10000,
          amountCents: 10000,
          serviceDate: null,
        },
      ],
    };
    const first = await upsertExternalInvoice(tenant.id, args);
    await upsertExternalInvoice(tenant.id, args);
    await upsertExternalInvoice(tenant.id, args);

    const all = await listInvoiceLines(tenant.id, first.invoice.id, { version: 'all' });
    expect(all).toHaveLength(1);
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

describe('external invoice header versioning', () => {
  it('snapshots the prior header before a material change (status: unpaid → paid)', async () => {
    const tenant = await createTestTenant();
    const v1 = await upsertExternalInvoice(tenant.id, {
      externalVendor: 'qbo',
      externalId: '600',
      docNumber: 'INV-600',
      customerId: null,
      externalCustomerId: null,
      txnDate: '2026-04-15',
      dueDate: '2026-05-15',
      totalCents: 50000,
      balanceCents: 50000,
      status: 'unpaid',
      vendorUpdatedAt: new Date('2026-04-15T12:00:00Z'),
      raw: { tag: 'v1' },
      lines: [],
    });
    expect(v1.action).toBe('inserted');

    // No history yet — first version is the current row, nothing closed.
    expect(await listInvoiceHeaderVersions(tenant.id, v1.invoice.id)).toHaveLength(0);

    // Operator paid it; status flips to 'paid'.
    await upsertExternalInvoice(tenant.id, {
      externalVendor: 'qbo',
      externalId: '600',
      docNumber: 'INV-600',
      customerId: null,
      externalCustomerId: null,
      txnDate: '2026-04-15',
      dueDate: '2026-05-15',
      totalCents: 50000,
      balanceCents: 0,
      status: 'paid',
      vendorUpdatedAt: new Date('2026-04-22T15:00:00Z'),
      raw: { tag: 'v2' },
      lines: [],
    });

    const history = await listInvoiceHeaderVersions(tenant.id, v1.invoice.id);
    expect(history).toHaveLength(1);
    expect(history[0]?.status).toBe('unpaid');
    expect(history[0]?.balanceCents).toBe(50000);

    // Current state reflects the new payment.
    const current = mustBeDefined(await getExternalInvoiceByExternalId(tenant.id, 'qbo', '600'));
    expect(current.status).toBe('paid');
    expect(current.balanceCents).toBe(0);
  });

  it('does not snapshot when nothing material changed (idempotent re-import)', async () => {
    const tenant = await createTestTenant();
    const args = {
      externalVendor: 'qbo',
      externalId: '610',
      docNumber: 'INV-610',
      customerId: null,
      externalCustomerId: '42',
      txnDate: '2026-04-15',
      dueDate: '2026-05-15',
      totalCents: 30000,
      balanceCents: 30000,
      status: 'unpaid' as const,
      vendorUpdatedAt: new Date('2026-04-15T12:00:00Z'),
      raw: { tag: 'stable' },
      lines: [],
    };
    const v1 = await upsertExternalInvoice(tenant.id, args);
    await upsertExternalInvoice(tenant.id, args);
    await upsertExternalInvoice(tenant.id, args);

    expect(await listInvoiceHeaderVersions(tenant.id, v1.invoice.id)).toHaveLength(0);
  });

  it('chains valid_from across multiple versions (audit shows continuous timeline)', async () => {
    const tenant = await createTestTenant();
    const base = {
      externalVendor: 'qbo',
      externalId: '620',
      docNumber: 'INV-620',
      customerId: null,
      externalCustomerId: null,
      txnDate: '2026-04-15',
      dueDate: '2026-05-15',
      lines: [],
    };
    const v1 = await upsertExternalInvoice(tenant.id, {
      ...base,
      totalCents: 10000,
      balanceCents: 10000,
      status: 'unpaid',
      vendorUpdatedAt: new Date('2026-04-15T00:00:00Z'),
      raw: { v: 1 },
    });
    // Wait a tick to ensure clock progress.
    await new Promise((r) => setTimeout(r, 10));
    await upsertExternalInvoice(tenant.id, {
      ...base,
      totalCents: 20000,
      balanceCents: 20000,
      status: 'unpaid',
      vendorUpdatedAt: new Date('2026-04-16T00:00:00Z'),
      raw: { v: 2 },
    });
    await new Promise((r) => setTimeout(r, 10));
    await upsertExternalInvoice(tenant.id, {
      ...base,
      totalCents: 20000,
      balanceCents: 0,
      status: 'paid',
      vendorUpdatedAt: new Date('2026-04-22T00:00:00Z'),
      raw: { v: 3 },
    });

    const history = await listInvoiceHeaderVersions(tenant.id, v1.invoice.id);
    expect(history).toHaveLength(2);
    expect(history.map((h) => h.totalCents)).toEqual([10000, 20000]);

    // Each version's valid_until lines up with the next version's
    // valid_from — the audit forms a continuous timeline.
    const v1Closed = history[0];
    const v2Closed = history[1];
    expect(v1Closed?.validUntil.getTime()).toBe(v2Closed?.validFrom.getTime());
  });

  it('does not snapshot for customer_id back-fills (non-material)', async () => {
    const tenant = await createTestTenant();
    const v1 = await upsertExternalInvoice(tenant.id, {
      externalVendor: 'qbo',
      externalId: '630',
      docNumber: null,
      customerId: null,
      externalCustomerId: '999',
      txnDate: null,
      dueDate: null,
      totalCents: 100,
      balanceCents: 0,
      status: 'paid',
      vendorUpdatedAt: null,
      raw: { stable: true },
      lines: [],
    });
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'late@cust.example');
    const linked = await backfillInvoiceCustomerLinks(tenant.id, 'qbo', '999', customer.customerId);
    expect(linked).toBe(1);

    // customer_id is reeve's local interpretation, not vendor data.
    // Back-filling it does not produce a header_versions row.
    expect(await listInvoiceHeaderVersions(tenant.id, v1.invoice.id)).toHaveLength(0);
  });

  it('does not snapshot an unchanged header when raw keys are reordered (canonical compare)', async () => {
    // SEQ13: JSONB does not preserve key order; the stored `raw` reads back in
    // Postgres' normalized order. An order-sensitive compare would treat an
    // identical-content re-import as a material change and snapshot a spurious
    // header version on every poll. canonicalJson sorts keys at every level so
    // the re-import is correctly seen as unchanged.
    const tenant = await createTestTenant();
    const base = {
      externalVendor: 'qbo',
      externalId: '640',
      docNumber: 'INV-640',
      customerId: null,
      externalCustomerId: '42',
      txnDate: '2026-04-15',
      dueDate: '2026-05-15',
      totalCents: 30000,
      balanceCents: 30000,
      status: 'unpaid' as const,
      vendorUpdatedAt: new Date('2026-04-15T12:00:00Z'),
      lines: [],
    };
    const v1 = await upsertExternalInvoice(tenant.id, {
      ...base,
      raw: { doc: 'INV-640', total: 30000, meta: { region: 'us', tier: 'a' } },
    });
    expect(v1.action).toBe('inserted');

    // Same content, keys reordered at both levels.
    await upsertExternalInvoice(tenant.id, {
      ...base,
      raw: { meta: { tier: 'a', region: 'us' }, total: 30000, doc: 'INV-640' },
    });

    expect(await listInvoiceHeaderVersions(tenant.id, v1.invoice.id)).toHaveLength(0);
  });

  it('snapshots a header version when only the raw JSON content changes', async () => {
    // Guards the other side of the canonical compare: a genuine change to
    // `raw` (not just key order) MUST still snapshot a prior version.
    const tenant = await createTestTenant();
    const base = {
      externalVendor: 'qbo',
      externalId: '641',
      docNumber: 'INV-641',
      customerId: null,
      externalCustomerId: null,
      txnDate: null,
      dueDate: null,
      totalCents: 1000,
      balanceCents: 1000,
      status: 'unpaid' as const,
      vendorUpdatedAt: null,
      lines: [],
    };
    const v1 = await upsertExternalInvoice(tenant.id, { ...base, raw: { note: 'a', seq: 1 } });
    await upsertExternalInvoice(tenant.id, { ...base, raw: { note: 'b', seq: 1 } });

    expect(await listInvoiceHeaderVersions(tenant.id, v1.invoice.id)).toHaveLength(1);
  });

  it('rolls back the header snapshot atomically when the header upsert fails', async () => {
    // SEQ10a: the upsert no longer issues its own BEGIN/COMMIT; it runs inside
    // withTenant's single transaction. The prior-state snapshot into
    // header_versions runs BEFORE the header upsert. Force the header upsert to
    // violate the status CHECK constraint; the whole withTenant transaction
    // must roll back, so the snapshot is undone (no orphan header version) and
    // the current header is unchanged.
    const tenant = await createTestTenant();
    const base = {
      externalVendor: 'qbo',
      externalId: 'inv_atomic',
      docNumber: 'INV-ATOMIC',
      customerId: null,
      externalCustomerId: null,
      txnDate: null,
      dueDate: null,
      totalCents: 1000,
      balanceCents: 1000,
      vendorUpdatedAt: null,
      lines: [],
    };
    const v1 = await upsertExternalInvoice(tenant.id, { ...base, status: 'unpaid', raw: { v: 1 } });

    await expect(
      upsertExternalInvoice(tenant.id, {
        ...base,
        // Invalid status: differs from 'unpaid' (so the prior header is
        // snapshotted first) and violates external_invoices_status_check.
        status: 'not_a_real_status' as InvoiceStatus,
        raw: { v: 2 },
      }),
    ).rejects.toThrow();

    // Snapshot rolled back with the failed upsert: no header version exists.
    expect(await listInvoiceHeaderVersions(tenant.id, v1.invoice.id)).toHaveLength(0);
    // Current header is unchanged.
    const current = mustBeDefined(
      await getExternalInvoiceByExternalId(tenant.id, 'qbo', 'inv_atomic'),
    );
    expect(current.status).toBe('unpaid');
  });
});
