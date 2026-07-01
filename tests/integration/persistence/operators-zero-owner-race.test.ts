// Regression test for the zero-active-owner concurrency race (DeepSec SEQ8).
//
// setOperatorRole / deactivateOperator did a read-then-write with no row
// lock. A concurrent transferOwnership could promote the target operator to
// owner between the read (which saw a non-owner and let the guard pass) and
// the write (which demoted or archived it) — leaving the tenant with ZERO
// active owners.
//
// These tests reproduce the interleave deterministically: a hand-managed
// transaction performs the transfer's writes and HOLDS the row lock while
// the mutation under test runs. Because the fix takes SELECT ... FOR UPDATE
// on the target, the mutation blocks behind the transfer, re-reads the
// post-transfer owner role, and refuses. The invariant asserted at the end
// is the load-bearing one: the tenant always retains exactly one active
// owner.

import { afterAll, describe, expect, it } from 'vitest';
import type { TenantId } from '../../../src/domain/types.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import {
  CannotChangeOwnerRoleError,
  CannotDeactivateSoleOwnerError,
  createOperator,
  deactivateOperator,
  setOperatorRole,
} from '../../../src/persistence/operators.js';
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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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

describe('zero-active-owner race protection', () => {
  it('deactivateOperator refuses to archive an operator being promoted to owner', async () => {
    const tenant = await createTestTenant();
    const ownerA = await createOperator(tenant.id, {
      email: 'race-owner-a@example.com',
      displayName: 'Owner A',
      status: 'active',
    });
    const journeyB = await createOperator(tenant.id, {
      email: 'race-journey-b@example.com',
      displayName: 'Journey B',
      status: 'active',
      role: 'journeyman',
    });

    // Hand-run transferOwnership(A -> B) but hold the transaction open so the
    // owner-promotion write on B keeps its row lock.
    const t1 = await getPool().connect();
    try {
      await t1.query('BEGIN');
      await t1.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenant.id]);
      await t1.query(`UPDATE operators SET role = 'journeyman' WHERE id = $1`, [ownerA.id]);
      await t1.query(`UPDATE operators SET role = 'owner' WHERE id = $1`, [journeyB.id]);

      // Fire the racing deactivation of B. It must block on B's row lock.
      const racing = deactivateOperator(tenant.id, journeyB.id);
      await sleep(200);
      // Release the transfer; the racing call now re-reads B as owner.
      await t1.query('COMMIT');

      await expect(racing).rejects.toBeInstanceOf(CannotDeactivateSoleOwnerError);
    } finally {
      t1.release();
    }

    expect(await countActiveOwners(tenant.id)).toBe(1);
  });

  it('setOperatorRole refuses to demote an operator being promoted to owner', async () => {
    const tenant = await createTestTenant();
    const ownerA = await createOperator(tenant.id, {
      email: 'race2-owner-a@example.com',
      displayName: 'Owner A',
      status: 'active',
    });
    const journeyB = await createOperator(tenant.id, {
      email: 'race2-journey-b@example.com',
      displayName: 'Journey B',
      status: 'active',
      role: 'journeyman',
    });

    const t1 = await getPool().connect();
    try {
      await t1.query('BEGIN');
      await t1.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenant.id]);
      await t1.query(`UPDATE operators SET role = 'journeyman' WHERE id = $1`, [ownerA.id]);
      await t1.query(`UPDATE operators SET role = 'owner' WHERE id = $1`, [journeyB.id]);

      // Fire a racing demotion of B to apprentice. It must block on B's lock.
      const racing = setOperatorRole(tenant.id, journeyB.id, 'apprentice');
      await sleep(200);
      await t1.query('COMMIT');

      await expect(racing).rejects.toBeInstanceOf(CannotChangeOwnerRoleError);
    } finally {
      t1.release();
    }

    expect(await countActiveOwners(tenant.id)).toBe(1);
  });

  it('still archives a genuine non-owner when a transfer demotes the old owner concurrently', async () => {
    // Sanity: the lock must not over-refuse. Archiving the OLD owner after a
    // committed transfer (it is now a journeyman) is legitimate.
    const tenant = await createTestTenant();
    const ownerA = await createOperator(tenant.id, {
      email: 'race3-owner-a@example.com',
      displayName: 'Owner A',
      status: 'active',
    });
    const journeyB = await createOperator(tenant.id, {
      email: 'race3-journey-b@example.com',
      displayName: 'Journey B',
      status: 'active',
      role: 'journeyman',
    });

    await withTenant(tenant.id, async (client) => {
      await client.query(`UPDATE operators SET role = 'journeyman' WHERE id = $1`, [ownerA.id]);
      await client.query(`UPDATE operators SET role = 'owner' WHERE id = $1`, [journeyB.id]);
    });

    // A (now a journeyman) can be archived without touching the owner count.
    const archived = await deactivateOperator(tenant.id, ownerA.id);
    expect(archived.status).toBe('archived');
    expect(await countActiveOwners(tenant.id)).toBe(1);
  });
});
