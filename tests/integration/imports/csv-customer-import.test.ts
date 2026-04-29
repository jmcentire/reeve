// CSV customer-import integration. Real Postgres for the customer +
// imported_external_records writes; the CSV content is a plain string
// fixture inline. Mirrors the QBO and Stripe customer-import tests.

import { afterAll, describe, expect, it } from 'vitest';
import { importCsvCustomers } from '../../../src/jobs/csv-customer-import.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { findCustomerByEmail } from '../../../src/persistence/customer-emails.js';
import { findImportedRecord } from '../../../src/persistence/imported-records.js';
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

describe('importCsvCustomers', () => {
  it('imports rows, lowercases email, and records provenance', async () => {
    const tenant = await createTestTenant();
    const csv = [
      'External ID,Email,Display Name',
      '101,BOB@CUST.EXAMPLE,Bob Customer',
      '102,alice@cust.example,Alice',
    ].join('\n');

    const result = await importCsvCustomers({
      tenantId: tenant.id,
      csvContent: csv,
      mapping: {
        emailColumn: 'Email',
        externalIdColumn: 'External ID',
        displayNameColumn: 'Display Name',
      },
      importLabel: 'first-batch',
    });

    expect(result).toEqual({
      fetched: 2,
      created: 2,
      linked: 0,
      skippedAlreadyImported: 0,
      errors: [],
    });

    const bob = await findCustomerByEmail(tenant.id, 'bob@cust.example');
    expect(bob).not.toBeNull();

    const provenance = await findImportedRecord(tenant.id, 'csv', 'customer', '101');
    expect(provenance).not.toBeNull();
    expect(provenance?.internalId).toBe(bob?.customerId);
  });

  it('re-import with the same importLabel is a complete no-op', async () => {
    const tenant = await createTestTenant();
    const csv = ['Email\nbob@cust.example\nalice@cust.example'].join('\n');

    const first = await importCsvCustomers({
      tenantId: tenant.id,
      csvContent: csv,
      mapping: { emailColumn: 'Email' },
      importLabel: 'sheet-2024',
    });
    expect(first.created).toBe(2);

    const second = await importCsvCustomers({
      tenantId: tenant.id,
      csvContent: csv,
      mapping: { emailColumn: 'Email' },
      importLabel: 'sheet-2024',
    });
    expect(second).toEqual({
      fetched: 2,
      created: 0,
      linked: 0,
      skippedAlreadyImported: 2,
      errors: [],
    });
  });

  it('different importLabel re-ingests the same email and links to the existing customer', async () => {
    const tenant = await createTestTenant();
    const csv = 'Email\nbob@cust.example';

    const first = await importCsvCustomers({
      tenantId: tenant.id,
      csvContent: csv,
      mapping: { emailColumn: 'Email' },
      importLabel: 'sheet-2024',
    });
    expect(first.created).toBe(1);

    const second = await importCsvCustomers({
      tenantId: tenant.id,
      csvContent: csv,
      mapping: { emailColumn: 'Email' },
      importLabel: 'sheet-2025',
    });
    // External id space is fresh, so we ingest the row, but email
    // dedup links to the existing customer instead of creating one.
    expect(second).toMatchObject({ fetched: 1, created: 0, linked: 1 });

    // Both imports should appear in the ledger.
    expect(
      await findImportedRecord(tenant.id, 'csv', 'customer', 'sheet-2024:line2'),
    ).not.toBeNull();
    expect(
      await findImportedRecord(tenant.id, 'csv', 'customer', 'sheet-2025:line2'),
    ).not.toBeNull();
  });

  it('two CSV rows with the same email collapse to one customer', async () => {
    const tenant = await createTestTenant();
    const csv = [
      'External ID,Email,Display Name',
      '1,bob@cust.example,Bob (long form)',
      '2,bob@cust.example,Bob',
    ].join('\n');

    const result = await importCsvCustomers({
      tenantId: tenant.id,
      csvContent: csv,
      mapping: {
        emailColumn: 'Email',
        externalIdColumn: 'External ID',
        displayNameColumn: 'Display Name',
      },
      importLabel: 'collapse-test',
    });
    expect(result.created).toBe(1);
    expect(result.linked).toBe(1);

    // Both ledger entries point at the same internal customer.
    const a = await findImportedRecord(tenant.id, 'csv', 'customer', '1');
    const b = await findImportedRecord(tenant.id, 'csv', 'customer', '2');
    expect(a?.internalId).toBe(b?.internalId);
  });

  it('reports per-row mapping errors without aborting other rows', async () => {
    const tenant = await createTestTenant();
    const csv = [
      'Email,Display Name',
      ',Anonymous',
      'bob@cust.example,Bob',
      'not-an-email,Confused',
    ].join('\n');

    const result = await importCsvCustomers({
      tenantId: tenant.id,
      csvContent: csv,
      mapping: { emailColumn: 'Email', displayNameColumn: 'Display Name' },
      importLabel: 'errs',
    });
    expect(result.fetched).toBe(1);
    expect(result.created).toBe(1);
    expect(result.errors).toHaveLength(2);
    expect(result.errors.map((e) => e.lineNumber)).toEqual([2, 4]);
  });

  it('top-level error when the email column is missing returns no fetched rows', async () => {
    const tenant = await createTestTenant();
    const csv = 'Name,Phone\nBob,+15550000';
    const result = await importCsvCustomers({
      tenantId: tenant.id,
      csvContent: csv,
      mapping: { emailColumn: 'Email' },
      importLabel: 'no-email-col',
    });
    expect(result.fetched).toBe(0);
    expect(result.created).toBe(0);
    expect(result.errors[0]?.error).toMatch(/email column "Email" not present/);
  });

  it('isolates imports across tenants (RLS)', async () => {
    const a = await createTestTenant('A');
    const b = await createTestTenant('B');
    await importCsvCustomers({
      tenantId: a.id,
      csvContent: 'Email\nbob@cust.example',
      mapping: { emailColumn: 'Email' },
      importLabel: 'tenant-a',
    });

    const seenFromB = await findCustomerByEmail(b.id, 'bob@cust.example');
    expect(seenFromB).toBeNull();
    expect(await findImportedRecord(b.id, 'csv', 'customer', 'tenant-a:line2')).toBeNull();
  });

  it('persists notes from the CSV onto a freshly-created customer', async () => {
    const tenant = await createTestTenant();
    const csv = ['Email,Notes', 'bob@cust.example,fix sink 2024 — call before arriving'].join('\n');

    const result = await importCsvCustomers({
      tenantId: tenant.id,
      csvContent: csv,
      mapping: { emailColumn: 'Email', notesColumn: 'Notes' },
      importLabel: 'with-notes',
    });
    expect(result.created).toBe(1);

    const provenance = await findImportedRecord(tenant.id, 'csv', 'customer', 'with-notes:line2');
    const internalId = provenance?.internalId as string | undefined;
    expect(internalId).toBeDefined();

    // Verify the customers row carries the notes.
    const { withTenant } = await import('../../../src/persistence/tenant-context.js');
    const customerNotes = await withTenant(tenant.id, async (client) => {
      const r = await client.query<{ notes: string | null }>(
        'SELECT notes FROM customers WHERE id = $1',
        [internalId],
      );
      return r.rows[0]?.notes ?? null;
    });
    expect(customerNotes).toBe('fix sink 2024 — call before arriving');
  });

  it('throws when importLabel is missing or empty (footgun guard)', async () => {
    const tenant = await createTestTenant();
    await expect(
      importCsvCustomers({
        tenantId: tenant.id,
        csvContent: 'Email\nbob@cust.example',
        mapping: { emailColumn: 'Email' },
        importLabel: '',
      }),
    ).rejects.toThrow(/importLabel is required/);
    await expect(
      importCsvCustomers({
        tenantId: tenant.id,
        csvContent: 'Email\nbob@cust.example',
        mapping: { emailColumn: 'Email' },
        importLabel: '   ',
      }),
    ).rejects.toThrow(/importLabel is required/);
  });
});
