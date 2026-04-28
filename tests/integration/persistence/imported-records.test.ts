// Imported-records ledger: idempotent insert, lookup by external,
// reverse lookup by internal, RLS isolation.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { findOrCreateCustomerByEmail } from '../../../src/persistence/customer-emails.js';
import {
  findImportedRecord,
  listImportedRecordsByInternal,
  recordImport,
} from '../../../src/persistence/imported-records.js';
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

describe('imported_external_records', () => {
  it('records a new import and finds it back', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'a@cust.example');

    const recorded = await recordImport(tenant.id, {
      source: 'qbo',
      externalType: 'customer',
      externalId: '42',
      internalType: 'customer',
      internalId: customer.customerId,
      raw: { DisplayName: 'A' },
    });
    expect(recorded.internalId).toBe(customer.customerId);

    const found = mustBeDefined(await findImportedRecord(tenant.id, 'qbo', 'customer', '42'));
    expect(found.internalId).toBe(customer.customerId);
    expect(found.raw).toEqual({ DisplayName: 'A' });
  });

  it('is idempotent: re-recording the same external_id leaves internal_id intact', async () => {
    const tenant = await createTestTenant();
    const a = await findOrCreateCustomerByEmail(tenant.id, 'a@cust.example');
    const b = await findOrCreateCustomerByEmail(tenant.id, 'b@cust.example');

    await recordImport(tenant.id, {
      source: 'qbo',
      externalType: 'customer',
      externalId: '42',
      internalType: 'customer',
      internalId: a.customerId,
    });
    // Re-recording the SAME (source, type, externalId) with a DIFFERENT
    // internal_id is a no-op; the original mapping wins. This protects
    // against a re-import accidentally re-pointing the row.
    const second = await recordImport(tenant.id, {
      source: 'qbo',
      externalType: 'customer',
      externalId: '42',
      internalType: 'customer',
      internalId: b.customerId,
    });
    expect(second.internalId).toBe(a.customerId);
  });

  it('lists imports by internal id (one customer can have many external mappings)', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'multi@cust.example');
    await recordImport(tenant.id, {
      source: 'qbo',
      externalType: 'customer',
      externalId: '100',
      internalType: 'customer',
      internalId: customer.customerId,
    });
    await recordImport(tenant.id, {
      source: 'stripe',
      externalType: 'customer',
      externalId: 'cus_abc',
      internalType: 'customer',
      internalId: customer.customerId,
    });
    const list = await listImportedRecordsByInternal(tenant.id, 'customer', customer.customerId);
    expect(list).toHaveLength(2);
    expect(new Set(list.map((r) => r.source))).toEqual(new Set(['qbo', 'stripe']));
  });

  it('isolates imports across tenants (RLS)', async () => {
    const tenantA = await createTestTenant('a');
    const tenantB = await createTestTenant('b');
    const ca = await findOrCreateCustomerByEmail(tenantA.id, 'a@cust.example');
    await recordImport(tenantA.id, {
      source: 'qbo',
      externalType: 'customer',
      externalId: '7',
      internalType: 'customer',
      internalId: ca.customerId,
    });
    const seenFromB = await findImportedRecord(tenantB.id, 'qbo', 'customer', '7');
    expect(seenFromB).toBeNull();
  });
});
