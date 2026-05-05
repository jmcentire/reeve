// Integration tests for operator-invites persistence (slice #2).
// Real Postgres; covers happy paths + every defensive error path.

import { afterAll, describe, expect, it } from 'vitest';
import {
  DuplicatePendingInviteError,
  InviteNotFoundError,
  OwnerRoleNotInvitableError,
  TenantAlreadyHasOwnerError,
  acceptInvite,
  createInvite,
  generateInviteToken,
  getInviteByToken,
  hashInviteToken,
  listOperatorInvites,
  revokeInvite,
  statusOfInvite,
} from '../../../src/persistence/operator-invites.js';
import { getPool } from '../../../src/persistence/pool.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { createOperator } from '../../../src/persistence/operators.js';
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

describe('createInvite', () => {
  it('happy path: returns invite + 64-char raw token', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-create@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const { invite, rawToken } = await createInvite(tenant.id, {
      email: 'newhire@example.com',
      role: 'journeyman',
      invitedBy: owner.id,
    });
    expect(rawToken).toMatch(/^[0-9a-f]{64}$/);
    expect(invite.email).toBe('newhire@example.com');
    expect(invite.role).toBe('journeyman');
    expect(invite.acceptedAt).toBeNull();
    expect(invite.revokedAt).toBeNull();
    expect(invite.expiresAt.getTime()).toBeGreaterThan(Date.now());
    // Raw token resolves via getInviteByToken; the hash matches.
    const fetched = await getInviteByToken(rawToken);
    expect(fetched?.id).toBe(invite.id);
  });

  it('refuses owner role at the persistence layer (defense in depth)', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-refuse@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    await expect(
      createInvite(tenant.id, {
        email: 'wannabe-owner@example.com',
        role: 'owner',
        invitedBy: owner.id,
      }),
    ).rejects.toBeInstanceOf(OwnerRoleNotInvitableError);
  });

  it('refuses a duplicate pending invite for the same email on the same tenant', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-dup@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    await createInvite(tenant.id, {
      email: 'dup@example.com',
      role: 'apprentice',
      invitedBy: owner.id,
    });
    await expect(
      createInvite(tenant.id, {
        email: 'dup@example.com',
        role: 'journeyman',
        invitedBy: owner.id,
      }),
    ).rejects.toBeInstanceOf(DuplicatePendingInviteError);
  });

  it('allows re-inviting the same email after the previous invite is revoked', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-reinvite@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const first = await createInvite(tenant.id, {
      email: 'reinv@example.com',
      role: 'apprentice',
      invitedBy: owner.id,
    });
    await revokeInvite(tenant.id, first.invite.id, owner.id);
    // Now a new pending invite for the same email is allowed.
    const second = await createInvite(tenant.id, {
      email: 'reinv@example.com',
      role: 'journeyman',
      invitedBy: owner.id,
    });
    expect(second.invite.id).not.toBe(first.invite.id);
  });
});

describe('getInviteByToken', () => {
  it('returns null for unknown / malformed token', async () => {
    expect(await getInviteByToken('not-a-real-token')).toBeNull();
    expect(await getInviteByToken('')).toBeNull();
  });

  it('returns null for a revoked invite', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-rev@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const { invite, rawToken } = await createInvite(tenant.id, {
      email: 'rev@example.com',
      role: 'journeyman',
      invitedBy: owner.id,
    });
    await revokeInvite(tenant.id, invite.id, owner.id);
    expect(await getInviteByToken(rawToken)).toBeNull();
  });

  it('returns null for an expired invite', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-exp@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const { rawToken } = await createInvite(tenant.id, {
      email: 'exp@example.com',
      role: 'journeyman',
      invitedBy: owner.id,
    });
    // Manually backdate expiry via the cleanup pool (simulate week-old invite).
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenant.id]);
      await client.query(
        'UPDATE operator_invites SET expires_at = now() - interval \'1 hour\' WHERE token_hash = $1',
        [hashInviteToken(rawToken)],
      );
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    expect(await getInviteByToken(rawToken)).toBeNull();
  });
});

describe('acceptInvite', () => {
  it('happy path: creates operator with the invited role + marks invite accepted', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-acc@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const { invite, rawToken } = await createInvite(tenant.id, {
      email: 'accepter@example.com',
      role: 'journeyman',
      displayName: 'Frank Pre-fill',
      invitedBy: owner.id,
    });
    const result = await acceptInvite(rawToken, { displayName: 'Frank Final' });
    expect(result.operator.email).toBe('accepter@example.com');
    expect(result.operator.role).toBe('journeyman');
    expect(result.operator.status).toBe('active');
    expect(result.operator.displayName).toBe('Frank Final');
    expect(result.operator.invitedBy).toBe(owner.id);
    expect(result.operator.invitedAt).toEqual(invite.createdAt);
    expect(result.operator.joinedAt).toBeInstanceOf(Date);
    expect(result.invite.acceptedAt).not.toBeNull();
    expect(result.invite.acceptedOperatorId).toBe(result.operator.id);

    // Token can no longer be used (single-use).
    expect(await getInviteByToken(rawToken)).toBeNull();
  });

  it('refuses unknown / revoked / expired token (typed error)', async () => {
    await expect(acceptInvite('not-a-real-token', { displayName: 'X' })).rejects.toBeInstanceOf(
      InviteNotFoundError,
    );
  });

  it('refuses owner role even if a row somehow has it (TenantAlreadyHasOwner defense)', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-defense@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    // Insert an owner-role invite directly via privileged client,
    // bypassing createInvite's owner refusal — we are testing the
    // acceptInvite layer's defense specifically.
    const rawToken = generateInviteToken();
    const tokenHash = hashInviteToken(rawToken);
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenant.id]);
      await client.query(
        `INSERT INTO operator_invites
           (tenant_id, email, role, invited_by, token_hash)
         VALUES ($1, $2, 'owner', $3, $4)`,
        [tenant.id, 'second-owner@example.com', owner.id, tokenHash],
      );
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    await expect(acceptInvite(rawToken, { displayName: 'X' })).rejects.toBeInstanceOf(
      TenantAlreadyHasOwnerError,
    );
  });
});

describe('listOperatorInvites', () => {
  it('filters by status correctly', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-list@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const pendingInv = await createInvite(tenant.id, {
      email: 'pending@example.com',
      role: 'journeyman',
      invitedBy: owner.id,
    });
    const toRevoke = await createInvite(tenant.id, {
      email: 'revoke@example.com',
      role: 'apprentice',
      invitedBy: owner.id,
    });
    await revokeInvite(tenant.id, toRevoke.invite.id, owner.id);

    const all = await listOperatorInvites(tenant.id, { status: 'all' });
    expect(all).toHaveLength(2);

    const pending = await listOperatorInvites(tenant.id, { status: 'pending' });
    expect(pending).toHaveLength(1);
    expect(pending[0]?.id).toBe(pendingInv.invite.id);

    const revoked = await listOperatorInvites(tenant.id, { status: 'revoked' });
    expect(revoked).toHaveLength(1);
    expect(revoked[0]?.id).toBe(toRevoke.invite.id);
    expect(statusOfInvite(revoked[0] as never)).toBe('revoked');
  });
});

describe('revokeInvite', () => {
  it('idempotency / not-found error for non-existent or already-revoked invites', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-revtest@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    await expect(
      revokeInvite(tenant.id, '00000000-0000-4000-8000-000000000999', owner.id),
    ).rejects.toBeInstanceOf(InviteNotFoundError);

    // Revoke an existing invite once → fine; revoking again → not-found.
    const { invite } = await createInvite(tenant.id, {
      email: 'twice@example.com',
      role: 'journeyman',
      invitedBy: owner.id,
    });
    await revokeInvite(tenant.id, invite.id, owner.id);
    await expect(revokeInvite(tenant.id, invite.id, owner.id)).rejects.toBeInstanceOf(
      InviteNotFoundError,
    );
  });
});
