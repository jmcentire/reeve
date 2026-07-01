// Integration test for platform-admin membership (DeepSec SEQ1 CRITICAL fix).
//
// Platform-admin authority is a SERVER-PROVISIONED row in platform_admins,
// keyed to an operator id — NOT a self-asserted email. These tests prove:
//   - a fresh operator is NOT an admin (fail-closed default);
//   - grant makes isPlatformAdmin true, revoke makes it false;
//   - grant is idempotent;
//   - membership is per-operator (granting one does not admit a sibling).

import { afterAll, describe, expect, it } from 'vitest';
import { createOperator } from '../../../src/persistence/operators.js';
import {
  grantPlatformAdmin,
  isPlatformAdmin,
  revokePlatformAdmin,
} from '../../../src/persistence/platform-admins.js';
import {
  closeAllPools,
  createTestTenant,
  withPrivilegedClient,
} from '../_helpers/db-test-fixtures.js';

afterAll(async () => {
  await closeAllPools();
});

const uniqueEmail = (label: string): string =>
  `${label}-${Math.random().toString(36).slice(2, 10)}@padmin.test`;

describe('platform-admin membership', () => {
  it('fail-closed: a fresh operator is not a platform admin', async () => {
    const tenant = await createTestTenant('padmin');
    const op = await createOperator(tenant.id, {
      email: uniqueEmail('founder'),
      displayName: 'Founder',
      status: 'active',
      role: 'owner',
    });
    expect(await isPlatformAdmin(op.id)).toBe(false);
  });

  it('grant makes isPlatformAdmin true (idempotently); revoke makes it false', async () => {
    const tenant = await createTestTenant('padmin');
    const op = await createOperator(tenant.id, {
      email: uniqueEmail('founder'),
      displayName: 'Founder',
      status: 'active',
      role: 'owner',
    });

    await withPrivilegedClient((client) => grantPlatformAdmin(client, op.id, 'integration-test'));
    expect(await isPlatformAdmin(op.id)).toBe(true);

    // Idempotent: granting again neither errors nor duplicates.
    await withPrivilegedClient((client) => grantPlatformAdmin(client, op.id, 'integration-test'));
    expect(await isPlatformAdmin(op.id)).toBe(true);

    await withPrivilegedClient((client) => revokePlatformAdmin(client, op.id));
    expect(await isPlatformAdmin(op.id)).toBe(false);
  });

  it('membership is per-operator: granting one does not admit a sibling', async () => {
    const tenant = await createTestTenant('padmin');
    const admin = await createOperator(tenant.id, {
      email: uniqueEmail('admin'),
      displayName: 'Admin',
      status: 'active',
      role: 'owner',
    });
    const other = await createOperator(tenant.id, {
      email: uniqueEmail('other'),
      displayName: 'Other',
      status: 'active',
      role: 'journeyman',
    });

    await withPrivilegedClient((client) =>
      grantPlatformAdmin(client, admin.id, 'integration-test'),
    );
    expect(await isPlatformAdmin(admin.id)).toBe(true);
    expect(await isPlatformAdmin(other.id)).toBe(false);
  });
});
