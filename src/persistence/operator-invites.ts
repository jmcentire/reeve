// Operator invites: persistence for the team-management slice (#99).
//
// Tokens are 32 random bytes, hex-encoded (64 chars). The DB stores only
// the SHA-256 of the raw token; the raw token leaves the system once,
// in the email body. A leak of the database does not yield valid
// invite tokens. Same shape as the magic_links pattern.
//
// Owner role is NEVER invitable. The first owner is set at signup; later
// owners are set via transfer-ownership in src/web/operator/team.tsx.
// The route layer rejects 'owner' invites with a clear error; this
// module rejects them too as defense in depth.

import { createHash, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { Operator, OperatorId, OperatorRole, TenantId } from '../domain/types.js';
import { operatorId as toOperatorId, tenantId as toTenantId } from '../domain/types.js';
import { getAuthPool } from './auth-pool.js';
import { withTenant } from './tenant-context.js';

// Generate a fresh single-use token. 32 random bytes → 64 hex chars.
// The cryptographic strength is the same as the magic_links token; the
// hex encoding makes the token URL-safe without further escaping.
export function generateInviteToken(): string {
  return randomBytes(32).toString('hex');
}

// Deterministic hash of a raw token. SHA-256 → hex (64 chars).
// Constant-time comparison is unnecessary here because we look up by
// hash equality (Postgres does a direct string compare on an indexed
// column), not by walking a list of secrets.
export function hashInviteToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex');
}

export interface OperatorInvite {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly email: string;
  readonly role: OperatorRole;
  readonly displayName: string | null;
  readonly invitedBy: OperatorId;
  readonly expiresAt: Date;
  readonly acceptedAt: Date | null;
  readonly acceptedOperatorId: OperatorId | null;
  readonly revokedAt: Date | null;
  readonly revokedBy: OperatorId | null;
  readonly createdAt: Date;
}

export type InviteStatus = 'pending' | 'accepted' | 'revoked' | 'expired';

export function statusOfInvite(invite: OperatorInvite, now: Date = new Date()): InviteStatus {
  if (invite.revokedAt !== null) return 'revoked';
  if (invite.acceptedAt !== null) return 'accepted';
  if (invite.expiresAt.getTime() < now.getTime()) return 'expired';
  return 'pending';
}

interface InviteRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly email: string;
  readonly role: OperatorRole;
  readonly display_name: string | null;
  readonly invited_by: string;
  readonly expires_at: Date;
  readonly accepted_at: Date | null;
  readonly accepted_operator_id: string | null;
  readonly revoked_at: Date | null;
  readonly revoked_by: string | null;
  readonly created_at: Date;
}

const INVITE_COLUMNS = `id, tenant_id, email, role, display_name, invited_by,
  expires_at, accepted_at, accepted_operator_id, revoked_at, revoked_by, created_at`;

function rowToInvite(row: InviteRow): OperatorInvite {
  return {
    id: row.id,
    tenantId: toTenantId(row.tenant_id),
    email: row.email,
    role: row.role,
    displayName: row.display_name,
    invitedBy: toOperatorId(row.invited_by),
    expiresAt: row.expires_at,
    acceptedAt: row.accepted_at,
    acceptedOperatorId: row.accepted_operator_id ? toOperatorId(row.accepted_operator_id) : null,
    revokedAt: row.revoked_at,
    revokedBy: row.revoked_by ? toOperatorId(row.revoked_by) : null,
    createdAt: row.created_at,
  };
}

// Errors callers can distinguish on. Each one corresponds to a
// known-and-recoverable condition; everything else propagates as the
// underlying pg error.
export class OwnerRoleNotInvitableError extends Error {
  constructor() {
    super("the 'owner' role cannot be granted via invite; use transfer-ownership instead");
    this.name = 'OwnerRoleNotInvitableError';
  }
}

export class DuplicatePendingInviteError extends Error {
  constructor(public readonly email: string) {
    super(`an invite is already pending for ${email}`);
    this.name = 'DuplicatePendingInviteError';
  }
}

export class InviteNotFoundError extends Error {
  constructor() {
    super('invite not found');
    this.name = 'InviteNotFoundError';
  }
}

export class TenantAlreadyHasOwnerError extends Error {
  constructor() {
    super('tenant already has an active owner');
    this.name = 'TenantAlreadyHasOwnerError';
  }
}

export interface CreateInviteInput {
  readonly email: string;
  readonly role: OperatorRole;
  readonly displayName?: string | null;
  readonly invitedBy: OperatorId;
}

export interface CreateInviteResult {
  readonly invite: OperatorInvite;
  // The raw token. Returned ONCE so the caller can include it in the
  // invite email; never persisted in this form. Subsequent reads
  // (getInviteByToken / listOperatorInvites) never expose the raw token.
  readonly rawToken: string;
}

// Owner-only at the route layer. Persistence rejects the owner role too
// — defense in depth — and rejects duplicate pending invites via the
// unique partial index.
export async function createInvite(
  tenantId: TenantId,
  input: CreateInviteInput,
): Promise<CreateInviteResult> {
  if (input.role === 'owner') {
    throw new OwnerRoleNotInvitableError();
  }
  const rawToken = generateInviteToken();
  const tokenHash = hashInviteToken(rawToken);
  return withTenant(tenantId, async (client) => {
    try {
      const result = await client.query<InviteRow>(
        `INSERT INTO operator_invites
           (tenant_id, email, role, display_name, invited_by, token_hash)
         VALUES ($1, lower($2), $3, $4, $5, $6)
         RETURNING ${INVITE_COLUMNS}`,
        [tenantId, input.email, input.role, input.displayName ?? null, input.invitedBy, tokenHash],
      );
      const row = result.rows[0];
      if (!row) throw new Error('insert operator_invite returned no row');
      return { invite: rowToInvite(row), rawToken };
    } catch (err) {
      // Postgres unique-violation on the partial index. The error code is
      // 23505 (unique_violation) and the constraint name carries the
      // index identifier.
      if (
        err !== null &&
        typeof err === 'object' &&
        'code' in err &&
        (err as { code?: string }).code === '23505'
      ) {
        throw new DuplicatePendingInviteError(input.email.toLowerCase());
      }
      throw err;
    }
  });
}

// Privileged path: looks up an invite by its raw token without a tenant
// context. The accept-invite flow needs this because the invitee has no
// tenant context yet — the invite IS the path to that context. The auth
// pool (BYPASSRLS) is used the same way magic-links lookup uses it.
//
// Returns null when:
//   - token is unknown
//   - token has expired
//   - invite has been accepted
//   - invite has been revoked
//
// Caller cannot distinguish between these (deliberate, for resistance
// to enumeration); the audit log captures which path was hit.
export async function getInviteByToken(rawToken: string): Promise<OperatorInvite | null> {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const tokenHash = hashInviteToken(rawToken);
  const result = await getAuthPool().query<InviteRow>(
    `SELECT ${INVITE_COLUMNS}
       FROM operator_invites
      WHERE token_hash = $1`,
    [tokenHash],
  );
  const row = result.rows[0];
  if (!row) return null;
  const invite = rowToInvite(row);
  const status = statusOfInvite(invite);
  if (status !== 'pending') return null;
  return invite;
}

// Atomic invite acceptance: insert operator + mark invite accepted,
// linking them. Wrapped in a transaction with tenant context set so
// RLS applies + the operators_one_owner_per_tenant invariant is
// enforced by the partial unique index.
//
// Pre-context invocation: the caller has the raw token but no tenant
// id. We use the auth pool, look up the invite + tenant id, then
// elevate that connection into the tenant scope before the inserts.
//
// Refuses if:
//   - the invite resolves to an owner-role row AND the tenant already
//     has an active owner (the partial unique index would also catch
//     this; the pre-check yields a typed error rather than a 23505)
//   - any step fails (rolled back; caller sees the underlying error)
export interface AcceptInviteInput {
  readonly displayName: string;
}

export interface AcceptInviteResult {
  readonly operator: Operator;
  readonly invite: OperatorInvite;
}

export async function acceptInvite(
  rawToken: string,
  input: AcceptInviteInput,
): Promise<AcceptInviteResult> {
  if (!rawToken) throw new InviteNotFoundError();
  if (!input.displayName?.trim()) {
    throw new Error('display name is required');
  }
  const tokenHash = hashInviteToken(rawToken);
  const pool = getAuthPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Lock the invite row for the duration of the tx so a concurrent
    // accept attempt waits + sees the accepted_at after commit.
    const inviteResult = await client.query<InviteRow>(
      `SELECT ${INVITE_COLUMNS}
         FROM operator_invites
        WHERE token_hash = $1
          FOR UPDATE`,
      [tokenHash],
    );
    const inviteRow = inviteResult.rows[0];
    if (!inviteRow) {
      await client.query('ROLLBACK');
      throw new InviteNotFoundError();
    }
    const invite = rowToInvite(inviteRow);
    const status = statusOfInvite(invite);
    if (status !== 'pending') {
      await client.query('ROLLBACK');
      throw new InviteNotFoundError();
    }

    // Elevate to tenant context so the operators INSERT is RLS-scoped
    // correctly. set_config with is_local=true is bounded to this tx.
    await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [invite.tenantId]);

    // Owner-role defense in depth: even though createInvite refuses
    // owner, the partial-unique-index on operators (one active owner
    // per tenant) catches it; we surface a typed error here instead
    // of letting the partial-index 23505 bubble.
    if (invite.role === 'owner') {
      // This check runs on the auth pool (BYPASSRLS), so the RLS policy does
      // NOT scope it to the invite's tenant — the set_config above is inert
      // for a BYPASSRLS role. An explicit `tenant_id = $1` predicate is
      // therefore required; without it the query would observe owners in
      // EVERY tenant and either falsely reject a legitimate first-owner
      // accept (any other tenant has an owner) or, worse, key the decision
      // off unrelated tenants' data.
      const ownerCheck = await client.query<{ id: string }>(
        `SELECT id FROM operators
          WHERE tenant_id = $1
            AND role = 'owner'
            AND status = 'active'
          LIMIT 1`,
        [invite.tenantId],
      );
      if (ownerCheck.rows.length > 0) {
        await client.query('ROLLBACK');
        throw new TenantAlreadyHasOwnerError();
      }
    }

    const now = new Date();
    const operatorResult = await client.query<{
      id: string;
      tenant_id: string;
      email: string;
      display_name: string;
      status: 'active' | 'invited' | 'suspended' | 'archived';
      role: OperatorRole;
      skill_profile: null;
      invited_by: string | null;
      invited_at: Date | null;
      joined_at: Date | null;
      created_at: Date;
      updated_at: Date;
    }>(
      `INSERT INTO operators (
         tenant_id, email, display_name, status, role,
         invited_by, invited_at, joined_at
       )
       VALUES ($1, lower($2), $3, 'active', $4, $5, $6, $7)
       RETURNING id, tenant_id, email, display_name, status, role,
                 skill_profile, invited_by, invited_at, joined_at,
                 created_at, updated_at`,
      [
        invite.tenantId,
        invite.email,
        input.displayName.trim(),
        invite.role,
        invite.invitedBy,
        invite.createdAt,
        now,
      ],
    );
    const operatorRow = operatorResult.rows[0];
    if (!operatorRow) {
      await client.query('ROLLBACK');
      throw new Error('insert operator returned no row');
    }

    await client.query(
      `UPDATE operator_invites
          SET accepted_at = $1, accepted_operator_id = $2
        WHERE id = $3`,
      [now, operatorRow.id, invite.id],
    );

    await client.query('COMMIT');

    const operator: Operator = {
      id: toOperatorId(operatorRow.id),
      tenantId: toTenantId(operatorRow.tenant_id),
      email: operatorRow.email,
      displayName: operatorRow.display_name,
      status: operatorRow.status,
      role: operatorRow.role,
      skillProfile: operatorRow.skill_profile,
      invitedBy: operatorRow.invited_by ? toOperatorId(operatorRow.invited_by) : null,
      invitedAt: operatorRow.invited_at,
      joinedAt: operatorRow.joined_at,
      createdAt: operatorRow.created_at,
      updatedAt: operatorRow.updated_at,
    };
    return {
      operator,
      invite: { ...invite, acceptedAt: now, acceptedOperatorId: operator.id },
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function revokeInvite(
  tenantId: TenantId,
  inviteId: string,
  revokedBy: OperatorId,
): Promise<OperatorInvite> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<InviteRow>(
      `UPDATE operator_invites
          SET revoked_at = now(), revoked_by = $1
        WHERE id = $2
          AND accepted_at IS NULL
          AND revoked_at IS NULL
        RETURNING ${INVITE_COLUMNS}`,
      [revokedBy, inviteId],
    );
    const row = result.rows[0];
    if (!row) throw new InviteNotFoundError();
    return rowToInvite(row);
  });
}

export interface ListInvitesOptions {
  readonly status?: InviteStatus | 'all';
  readonly limit?: number; // default 50
}

// Lists invites for the management page. Status filter runs in SQL where
// possible; the 'expired' filter requires a now()-aware predicate so it
// uses a raw WHERE.
export async function listOperatorInvites(
  tenantId: TenantId,
  options: ListInvitesOptions = {},
): Promise<readonly OperatorInvite[]> {
  const limit = options.limit ?? 50;
  const status = options.status ?? 'all';
  return withTenant(tenantId, async (client) => {
    let where = '';
    switch (status) {
      case 'pending':
        where = 'WHERE accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()';
        break;
      case 'accepted':
        where = 'WHERE accepted_at IS NOT NULL';
        break;
      case 'revoked':
        where = 'WHERE revoked_at IS NOT NULL';
        break;
      case 'expired':
        where = 'WHERE accepted_at IS NULL AND revoked_at IS NULL AND expires_at <= now()';
        break;
      case 'all':
        where = '';
        break;
    }
    const result = await client.query<InviteRow>(
      `SELECT ${INVITE_COLUMNS}
         FROM operator_invites
         ${where}
        ORDER BY created_at DESC
        LIMIT $1`,
      [limit],
    );
    return result.rows.map(rowToInvite);
  });
}

// Tx-scoped helper for callers that already hold a tenant client (e.g.,
// the team route handlers that emit events in the same transaction as
// the role change). Mostly a convenience over revokeInvite for cases
// where the route wants the row + the audit-event in one atomic step.
export async function revokeInviteIn(
  client: PoolClient,
  inviteId: string,
  revokedBy: OperatorId,
): Promise<OperatorInvite> {
  const result = await client.query<InviteRow>(
    `UPDATE operator_invites
        SET revoked_at = now(), revoked_by = $1
      WHERE id = $2
        AND accepted_at IS NULL
        AND revoked_at IS NULL
      RETURNING ${INVITE_COLUMNS}`,
    [revokedBy, inviteId],
  );
  const row = result.rows[0];
  if (!row) throw new InviteNotFoundError();
  return rowToInvite(row);
}
