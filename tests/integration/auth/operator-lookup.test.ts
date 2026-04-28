// Operator email lookup via the privileged auth pool. Verifies the
// pre-tenant lookup path that the magic-link login flow depends on.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { createOperator, lookupOperatorByEmail } from '../../../src/persistence/operators.js';
import { closeAllPools, createTestTenant } from '../_helpers/db-test-fixtures.js';

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

const uniqueEmail = (label = 'test') =>
  `${label}-${Math.random().toString(36).slice(2, 10)}@example.invalid`;

describe('operator email lookup (pre-tenant)', () => {
  it('returns null for an unknown email', async () => {
    expect(await lookupOperatorByEmail('nobody@example.invalid')).toBeNull();
  });

  it('finds an operator created under tenant context', async () => {
    const tenant = await createTestTenant();
    const email = uniqueEmail('alice');
    const operator = await createOperator(tenant.id, {
      email,
      displayName: 'Alice',
      status: 'active',
    });
    const found = await lookupOperatorByEmail(email);
    expect(found?.id).toBe(operator.id);
    expect(found?.tenantId).toBe(tenant.id);
  });

  it('email matching is case-insensitive (citext)', async () => {
    const tenant = await createTestTenant();
    const email = uniqueEmail('mixedcase');
    await createOperator(tenant.id, {
      email,
      displayName: 'Mixed Case',
      status: 'active',
    });
    const found = await lookupOperatorByEmail(email.toUpperCase());
    expect(found).not.toBeNull();
    expect(found?.email.toLowerCase()).toBe(email.toLowerCase());
  });

  it('omits archived operators from results', async () => {
    const tenant = await createTestTenant();
    const email = uniqueEmail('archived');
    await createOperator(tenant.id, {
      email,
      displayName: 'Archived',
      status: 'archived',
    });
    expect(await lookupOperatorByEmail(email)).toBeNull();
  });

  it('returns the right operator when multiple tenants exist', async () => {
    const tenantA = await createTestTenant('A');
    const tenantB = await createTestTenant('B');
    const emailA = uniqueEmail('a');
    const emailB = uniqueEmail('b');
    const opA = await createOperator(tenantA.id, {
      email: emailA,
      displayName: 'A',
      status: 'active',
    });
    const opB = await createOperator(tenantB.id, {
      email: emailB,
      displayName: 'B',
      status: 'active',
    });
    expect((await lookupOperatorByEmail(emailA))?.id).toBe(opA.id);
    expect((await lookupOperatorByEmail(emailB))?.id).toBe(opB.id);
  });
});
