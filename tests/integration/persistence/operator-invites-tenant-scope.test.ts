// Regression test for the cross-tenant owner-existence check in
// acceptInvite (DeepSec SEQ8).
//
// acceptInvite runs its "does this tenant already have an active owner?"
// guard on the auth pool (BYPASSRLS). RLS does NOT scope a BYPASSRLS role,
// and the in-tx set_config is inert for it, so without an explicit
// `tenant_id = $1` predicate the query observes owners in EVERY tenant.
// The effect: a legitimate first-owner accept for a tenant with no owner is
// falsely rejected the moment ANY other tenant has an owner.
//
// These tests pin the tenant-scoping: a first-owner accept succeeds even
// when a different tenant already has an owner, while the same-tenant
// defense still fires.

import { afterAll, describe, expect, it } from 'vitest';
import type { TenantId } from '../../../src/domain/types.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import {
  TenantAlreadyHasOwnerError,
  acceptInvite,
  generateInviteToken,
  hashInviteToken,
} from '../../../src/persistence/operator-invites.js';
import { createOperator } from '../../../src/persistence/operators.js';
import { getPool } from '../../../src/persistence/pool.js';
import { withTenant } from '../../../src/persistence/tenant-context.js';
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

// Insert an owner-role invite directly, bypassing createInvite's owner
// refusal — we are exercising acceptInvite's tenant-scoped guard.
async function insertOwnerInvite(
  tenantId: TenantId,
  email: string,
  invitedBy: string,
): Promise<string> {
  const rawToken = generateInviteToken();
  const tokenHash = hashInviteToken(rawToken);
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenantId]);
    await client.query(
      `INSERT INTO operator_invites (tenant_id, email, role, invited_by, token_hash)
       VALUES ($1, $2, 'owner', $3, $4)`,
      [tenantId, email, invitedBy, tokenHash],
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  return rawToken;
}

async function countActiveOwners(tenantId: TenantId): Promise<number> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
         FROM operators
        WHERE role = 'owner' AND status = 'active'`,
    );
    return Number(result.rows[0]?.count ?? '0');
  });
}

describe('acceptInvite owner-check tenant scoping', () => {
  it('accepts a first-owner invite even when another tenant already has an owner', async () => {
    // Tenant A: already has an active owner.
    const tenantA = await createTestTenant('scope-a');
    await createOperator(tenantA.id, {
      email: 'existing-owner-a@example.com',
      displayName: 'Owner A',
      status: 'active',
    });

    // Tenant B: has NO owner yet, only a journeyman who can be the inviter.
    const tenantB = await createTestTenant('scope-b');
    const inviterB = await createOperator(tenantB.id, {
      email: 'inviter-b@example.com',
      displayName: 'Inviter B',
      status: 'active',
      role: 'journeyman',
    });

    const rawToken = await insertOwnerInvite(tenantB.id, 'first-owner-b@example.com', inviterB.id);

    // With the un-scoped check this would falsely throw
    // TenantAlreadyHasOwnerError because tenant A has an owner.
    const result = await acceptInvite(rawToken, { displayName: 'First Owner B' });
    expect(result.operator.role).toBe('owner');
    expect(result.operator.status).toBe('active');
    expect(result.operator.tenantId).toBe(tenantB.id);

    expect(await countActiveOwners(tenantB.id)).toBe(1);
    // Tenant A is untouched.
    expect(await countActiveOwners(tenantA.id)).toBe(1);
  });

  it('still refuses an owner invite when THIS tenant already has an owner', async () => {
    const tenant = await createTestTenant('scope-c');
    const owner = await createOperator(tenant.id, {
      email: 'existing-owner-c@example.com',
      displayName: 'Owner C',
      status: 'active',
    });

    const rawToken = await insertOwnerInvite(tenant.id, 'second-owner-c@example.com', owner.id);

    await expect(acceptInvite(rawToken, { displayName: 'Second Owner C' })).rejects.toBeInstanceOf(
      TenantAlreadyHasOwnerError,
    );
    expect(await countActiveOwners(tenant.id)).toBe(1);
  });
});
