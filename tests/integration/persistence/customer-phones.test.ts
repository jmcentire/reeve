// customer_phones persistence: phone-based dedup mirroring
// customer_emails. Includes the E.164 normalizer that callers use to
// turn operator CSV / inbound webhook strings into the format the DB
// CHECK constraint accepts.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import {
  attachPhoneToCustomer,
  findCustomerByPhone,
  findOrCreateCustomerByPhone,
  normalizePhoneE164,
} from '../../../src/persistence/customer-phones.js';
import { createCustomer } from '../../../src/persistence/customers.js';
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

describe('normalizePhoneE164', () => {
  it('passes through valid E.164 input', () => {
    expect(normalizePhoneE164('+15555550100')).toBe('+15555550100');
  });

  it('adds +1 to a 10-digit US/CA number', () => {
    expect(normalizePhoneE164('5555550100')).toBe('+15555550100');
    expect(normalizePhoneE164('(555) 555-0100')).toBe('+15555550100');
    expect(normalizePhoneE164('555.555.0100')).toBe('+15555550100');
  });

  it('promotes a leading-1 11-digit number to E.164', () => {
    expect(normalizePhoneE164('15555550100')).toBe('+15555550100');
    expect(normalizePhoneE164('1-555-555-0100')).toBe('+15555550100');
  });

  it('rejects empty, too-short, and unrecognized lengths', () => {
    expect(normalizePhoneE164('')).toBeNull();
    expect(normalizePhoneE164('   ')).toBeNull();
    expect(normalizePhoneE164('555-0100')).toBeNull();
    expect(normalizePhoneE164('123456789012345678')).toBeNull();
  });

  it('rejects non-NANP locales for v0 (libphonenumber arrives later)', () => {
    expect(normalizePhoneE164('20 7946 0958', 'GB')).toBeNull();
  });
});

describe('customer-phones persistence', () => {
  it('findCustomerByPhone returns null when no match', async () => {
    const tenant = await createTestTenant();
    expect(await findCustomerByPhone(tenant.id, '+15555550100')).toBeNull();
  });

  it('attaches a phone to an existing customer and finds it back', async () => {
    const tenant = await createTestTenant();
    const customer = await createCustomer(tenant.id, { displayName: 'Bob' });
    await attachPhoneToCustomer(tenant.id, customer.id, '+15555550100');

    const found = await findCustomerByPhone(tenant.id, '+15555550100');
    expect(found?.customerId).toBe(customer.id);
    expect(found?.phoneE164).toBe('+15555550100');
  });

  it('attachPhoneToCustomer is idempotent on the (tenant, phone) pair', async () => {
    const tenant = await createTestTenant();
    const customer = await createCustomer(tenant.id, { displayName: 'Bob' });
    const first = await attachPhoneToCustomer(tenant.id, customer.id, '+15555550100');
    const second = await attachPhoneToCustomer(tenant.id, customer.id, '+15555550100');
    expect(first.id).toBe(second.id);
  });

  it('does NOT re-point an existing phone to a different customer', async () => {
    const tenant = await createTestTenant();
    const bob = await createCustomer(tenant.id, { displayName: 'Bob' });
    const alice = await createCustomer(tenant.id, { displayName: 'Alice' });
    await attachPhoneToCustomer(tenant.id, bob.id, '+15555550100');

    // Trying to attach the same phone to Alice silently keeps Bob.
    const result = await attachPhoneToCustomer(tenant.id, alice.id, '+15555550100');
    expect(result.customerId).toBe(bob.id);
  });

  it('findOrCreateCustomerByPhone creates a fresh customer the first time', async () => {
    const tenant = await createTestTenant();
    const result = await findOrCreateCustomerByPhone(
      tenant.id,
      '+15555550100',
      'Bob from sms',
      'first contact via SMS',
    );
    expect(result.created).toBe(true);
    expect(result.customer.displayName).toBe('Bob from sms');
    expect(result.customer.notes).toBe('first contact via SMS');

    // Second call returns the same customer; hints are ignored.
    const second = await findOrCreateCustomerByPhone(
      tenant.id,
      '+15555550100',
      'Different name (ignored)',
      'Different notes (ignored)',
    );
    expect(second.created).toBe(false);
    expect(second.customerId).toBe(result.customerId);
    expect(second.customer.displayName).toBe('Bob from sms');
  });

  it('isolates phones across tenants (RLS)', async () => {
    const a = await createTestTenant('A');
    const b = await createTestTenant('B');
    const cust = await createCustomer(a.id, { displayName: 'Tenant-A Bob' });
    await attachPhoneToCustomer(a.id, cust.id, '+15555550100');

    expect(await findCustomerByPhone(b.id, '+15555550100')).toBeNull();
    expect(await findCustomerByPhone(a.id, '+15555550100')).not.toBeNull();
  });

  it('rejects shape-malformed phones at the DB CHECK', async () => {
    const tenant = await createTestTenant();
    const customer = await createCustomer(tenant.id, { displayName: 'Bob' });
    await expect(attachPhoneToCustomer(tenant.id, customer.id, '5555550100')).rejects.toThrow();
    await expect(attachPhoneToCustomer(tenant.id, customer.id, '+0123')).rejects.toThrow();
  });
});
