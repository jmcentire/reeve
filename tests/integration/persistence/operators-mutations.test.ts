// Integration tests for the operator-mutation persistence functions
// added in slice #2: setOperatorRole, deactivateOperator,
// transferOwnership. These are the structural invariants the team-
// management surface depends on.

import { afterAll, describe, expect, it } from 'vitest';
import { operatorId as toOperatorId } from '../../../src/domain/types.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import {
  CannotChangeOwnerRoleError,
  CannotDeactivateSoleOwnerError,
  CannotPromoteToOwnerError,
  OperatorNotFoundError,
  TransferOwnershipMismatchError,
  createOperator,
  deactivateOperator,
  getOperatorById,
  setOperatorRole,
  transferOwnership,
} from '../../../src/persistence/operators.js';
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

describe('setOperatorRole', () => {
  it('changes a non-owner role and persists', async () => {
    const tenant = await createTestTenant();
    await createOperator(tenant.id, {
      email: 'owner-set@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const journey = await createOperator(tenant.id, {
      email: 'jay-set@example.com',
      displayName: 'Jay',
      status: 'active',
      role: 'journeyman',
    });
    const updated = await setOperatorRole(tenant.id, journey.id, 'apprentice');
    expect(updated.role).toBe('apprentice');
    const reread = await getOperatorById(tenant.id, journey.id);
    expect(reread?.role).toBe('apprentice');
  });

  it('refuses to change the owner role', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-refuse-change@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    await expect(setOperatorRole(tenant.id, owner.id, 'journeyman')).rejects.toBeInstanceOf(
      CannotChangeOwnerRoleError,
    );
  });

  it('refuses to promote anyone to owner', async () => {
    const tenant = await createTestTenant();
    await createOperator(tenant.id, {
      email: 'owner-set-promo@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const journey = await createOperator(tenant.id, {
      email: 'jay-promo@example.com',
      displayName: 'Jay',
      status: 'active',
      role: 'journeyman',
    });
    await expect(setOperatorRole(tenant.id, journey.id, 'owner')).rejects.toBeInstanceOf(
      CannotPromoteToOwnerError,
    );
  });

  it('reports OperatorNotFound for a missing operator', async () => {
    const tenant = await createTestTenant();
    await expect(
      setOperatorRole(
        tenant.id,
        toOperatorId('00000000-0000-4000-8000-deadbeefdead'),
        'journeyman',
      ),
    ).rejects.toBeInstanceOf(OperatorNotFoundError);
  });
});

describe('deactivateOperator', () => {
  it('archives a non-owner', async () => {
    const tenant = await createTestTenant();
    await createOperator(tenant.id, {
      email: 'owner-deact-other@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const journey = await createOperator(tenant.id, {
      email: 'jay-deact@example.com',
      displayName: 'Jay',
      status: 'active',
      role: 'journeyman',
    });
    const updated = await deactivateOperator(tenant.id, journey.id);
    expect(updated.status).toBe('archived');
  });

  it('refuses to deactivate the only active owner', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'sole-owner@example.com',
      displayName: 'Sole',
      status: 'active',
    });
    await expect(deactivateOperator(tenant.id, owner.id)).rejects.toBeInstanceOf(
      CannotDeactivateSoleOwnerError,
    );
  });

  it('idempotent: re-deactivating an already-archived operator is a no-op', async () => {
    const tenant = await createTestTenant();
    await createOperator(tenant.id, {
      email: 'owner-idem@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const journey = await createOperator(tenant.id, {
      email: 'jay-idem@example.com',
      displayName: 'Jay',
      status: 'active',
      role: 'journeyman',
    });
    await deactivateOperator(tenant.id, journey.id);
    const second = await deactivateOperator(tenant.id, journey.id);
    expect(second.status).toBe('archived');
  });
});

describe('transferOwnership', () => {
  it('atomically demotes current owner + promotes target', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-xfer-from@example.com',
      displayName: 'OldOwner',
      status: 'active',
    });
    const target = await createOperator(tenant.id, {
      email: 'target-xfer@example.com',
      displayName: 'NewOwner',
      status: 'active',
      role: 'journeyman',
    });
    const result = await transferOwnership(tenant.id, {
      currentOwnerId: owner.id,
      targetOperatorId: target.id,
      demotedRole: 'journeyman',
    });
    expect(result.demoted.role).toBe('journeyman');
    expect(result.promoted.role).toBe('owner');
    // Re-read to confirm persistence.
    const oldOwnerReread = await getOperatorById(tenant.id, owner.id);
    const newOwnerReread = await getOperatorById(tenant.id, target.id);
    expect(oldOwnerReread?.role).toBe('journeyman');
    expect(newOwnerReread?.role).toBe('owner');
  });

  it('honors the partial unique index — only one owner per tenant after', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-xfer-index@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const target = await createOperator(tenant.id, {
      email: 'target-xfer-index@example.com',
      displayName: 'Target',
      status: 'active',
      role: 'journeyman',
    });
    await transferOwnership(tenant.id, {
      currentOwnerId: owner.id,
      targetOperatorId: target.id,
      demotedRole: 'journeyman',
    });
    // The partial index `operators_one_owner_per_tenant` should still be
    // satisfied — exactly one active owner per tenant.
    const fresh = await getOperatorById(tenant.id, target.id);
    expect(fresh?.role).toBe('owner');
    const previous = await getOperatorById(tenant.id, owner.id);
    expect(previous?.role).toBe('journeyman');
  });

  it('refuses if target operator is not active', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-xfer-inactive@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const inactive = await createOperator(tenant.id, {
      email: 'inactive-xfer@example.com',
      displayName: 'Inactive',
      status: 'invited',
      role: 'journeyman',
    });
    await expect(
      transferOwnership(tenant.id, {
        currentOwnerId: owner.id,
        targetOperatorId: inactive.id,
        demotedRole: 'journeyman',
      }),
    ).rejects.toBeInstanceOf(TransferOwnershipMismatchError);
  });

  it('refuses to demote to owner', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-xfer-demoteowner@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const target = await createOperator(tenant.id, {
      email: 'target-xfer-demoteowner@example.com',
      displayName: 'Target',
      status: 'active',
      role: 'journeyman',
    });
    await expect(
      transferOwnership(tenant.id, {
        currentOwnerId: owner.id,
        targetOperatorId: target.id,
        demotedRole: 'owner',
      }),
    ).rejects.toBeInstanceOf(TransferOwnershipMismatchError);
  });
});
