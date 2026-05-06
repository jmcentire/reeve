// Operator persistence. Most operations require tenant context; the email
// lookup that supports magic-link auth uses the privileged auth pool to
// bypass RLS (the pre-auth lookup happens before tenant context is known).

import type {
  Operator,
  OperatorId,
  OperatorRole,
  OperatorSkillProfile,
  OperatorStatus,
  TenantId,
} from '../domain/types.js';
import { operatorId as toOperatorId, tenantId as toTenantId } from '../domain/types.js';
import { getAuthPool } from './auth-pool.js';
import { withTenant } from './tenant-context.js';

const OPERATOR_COLUMNS = `id, tenant_id, email, display_name, status, role,
       skill_profile, invited_by, invited_at, joined_at, created_at, updated_at`;

interface OperatorRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly email: string;
  readonly display_name: string;
  readonly status: OperatorStatus;
  readonly role: OperatorRole;
  readonly skill_profile: OperatorSkillProfile | null;
  readonly invited_by: string | null;
  readonly invited_at: Date | null;
  readonly joined_at: Date | null;
  readonly created_at: Date;
  readonly updated_at: Date;
}

function rowToOperator(row: OperatorRow): Operator {
  return {
    id: toOperatorId(row.id),
    tenantId: toTenantId(row.tenant_id),
    email: row.email,
    displayName: row.display_name,
    status: row.status,
    role: row.role,
    skillProfile: row.skill_profile,
    invitedBy: row.invited_by ? toOperatorId(row.invited_by) : null,
    invitedAt: row.invited_at,
    joinedAt: row.joined_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface CreateOperatorInput {
  readonly email: string;
  readonly displayName: string;
  readonly status?: OperatorStatus;
  readonly role?: OperatorRole;
  readonly skillProfile?: OperatorSkillProfile | null;
  readonly invitedBy?: OperatorId | null;
  readonly invitedAt?: Date | null;
  readonly joinedAt?: Date | null;
}

export async function createOperator(
  tenantId: TenantId,
  input: CreateOperatorInput,
): Promise<Operator> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<OperatorRow>(
      `INSERT INTO operators (
         tenant_id, email, display_name, status, role,
         skill_profile, invited_by, invited_at, joined_at
       )
       VALUES (
         $1, $2, $3, COALESCE($4, 'invited'), COALESCE($5, 'owner'),
         $6, $7, $8, $9
       )
       RETURNING ${OPERATOR_COLUMNS}`,
      [
        tenantId,
        input.email,
        input.displayName,
        input.status ?? null,
        input.role ?? null,
        input.skillProfile ?? null,
        input.invitedBy ?? null,
        input.invitedAt ?? null,
        input.joinedAt ?? null,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('insert operator returned no row');
    return rowToOperator(row);
  });
}

export async function getOperatorById(
  tenantId: TenantId,
  id: OperatorId,
): Promise<Operator | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<OperatorRow>(
      `SELECT ${OPERATOR_COLUMNS}
         FROM operators WHERE id = $1`,
      [id],
    );
    const row = result.rows[0];
    return row ? rowToOperator(row) : null;
  });
}

// Lists active operators for a tenant. Used by the morning-summary
// cycle to address the email and append the chat turn under their id.
export async function listActiveOperatorsForTenant(
  tenantId: TenantId,
): Promise<readonly Operator[]> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<OperatorRow>(
      `SELECT ${OPERATOR_COLUMNS}
         FROM operators
        WHERE status = 'active'
        ORDER BY created_at ASC`,
    );
    return result.rows.map(rowToOperator);
  });
}

// Lists active operators for a tenant filtered by role. Drives role-scoped
// review-queue visibility and skill-job routing (the Logistics agent only
// considers role IN ('owner','journeyman','apprentice') as job-eligible).
export async function listActiveOperatorsByRole(
  tenantId: TenantId,
  roles: readonly OperatorRole[],
): Promise<readonly Operator[]> {
  if (roles.length === 0) return [];
  return withTenant(tenantId, async (client) => {
    const result = await client.query<OperatorRow>(
      `SELECT ${OPERATOR_COLUMNS}
         FROM operators
        WHERE status = 'active'
          AND role = ANY($1::text[])
        ORDER BY created_at ASC`,
      [roles],
    );
    return result.rows.map(rowToOperator);
  });
}

// PRIVILEGED. Looks up an operator by email without tenant context. Used
// only by the magic-link auth flow. Production deployments should restrict
// the auth-pool role's access to this single query path.
export async function lookupOperatorByEmail(email: string): Promise<Operator | null> {
  const result = await getAuthPool().query<OperatorRow>(
    `SELECT ${OPERATOR_COLUMNS}
       FROM operators
      WHERE email = $1
        AND status <> 'archived'`,
    [email],
  );
  const row = result.rows[0];
  return row ? rowToOperator(row) : null;
}

// Role mutations for the team-management surface. The route layer
// enforces owner-only authorization; this layer enforces structural
// invariants (don't accidentally produce a tenant with no owner).

export class CannotChangeOwnerRoleError extends Error {
  constructor() {
    super('the owner role cannot be changed via setOperatorRole; use transferOwnership instead');
    this.name = 'CannotChangeOwnerRoleError';
  }
}

export class CannotPromoteToOwnerError extends Error {
  constructor() {
    super(
      "operators cannot be promoted to 'owner' via setOperatorRole; use transferOwnership instead",
    );
    this.name = 'CannotPromoteToOwnerError';
  }
}

export class OperatorNotFoundError extends Error {
  constructor(public readonly operatorId: OperatorId) {
    super(`operator ${operatorId} not found`);
    this.name = 'OperatorNotFoundError';
  }
}

export class CannotDeactivateSoleOwnerError extends Error {
  constructor() {
    super('cannot deactivate the only active owner of a tenant; transfer ownership first');
    this.name = 'CannotDeactivateSoleOwnerError';
  }
}

// Change the role of a non-owner operator. Refuses to change owners
// (the transfer-ownership path is the only way to demote an owner) and
// refuses to promote anyone to owner (same path required). Returns the
// updated operator.
export async function setOperatorRole(
  tenantId: TenantId,
  operatorId: OperatorId,
  newRole: OperatorRole,
): Promise<Operator> {
  if (newRole === 'owner') {
    throw new CannotPromoteToOwnerError();
  }
  return withTenant(tenantId, async (client) => {
    const current = await client.query<OperatorRow>(
      `SELECT ${OPERATOR_COLUMNS} FROM operators WHERE id = $1`,
      [operatorId],
    );
    const currentRow = current.rows[0];
    if (!currentRow) throw new OperatorNotFoundError(operatorId);
    if (currentRow.role === 'owner') {
      throw new CannotChangeOwnerRoleError();
    }
    const result = await client.query<OperatorRow>(
      `UPDATE operators SET role = $1
        WHERE id = $2
        RETURNING ${OPERATOR_COLUMNS}`,
      [newRole, operatorId],
    );
    const row = result.rows[0];
    if (!row) throw new OperatorNotFoundError(operatorId);
    return rowToOperator(row);
  });
}

// Archive an operator. Refuses if the target is the sole active owner
// (the partial unique index `operators_one_owner_per_tenant` would also
// prevent the next signup from succeeding; surfacing a typed error here
// gives the route a clean 400-with-message path).
//
// Idempotent: archiving an already-archived operator is a no-op.
export async function deactivateOperator(
  tenantId: TenantId,
  operatorId: OperatorId,
): Promise<Operator> {
  return withTenant(tenantId, async (client) => {
    const current = await client.query<OperatorRow>(
      `SELECT ${OPERATOR_COLUMNS} FROM operators WHERE id = $1`,
      [operatorId],
    );
    const currentRow = current.rows[0];
    if (!currentRow) throw new OperatorNotFoundError(operatorId);
    if (currentRow.status === 'archived') {
      return rowToOperator(currentRow);
    }
    if (currentRow.role === 'owner' && currentRow.status === 'active') {
      // Count other active owners (which the partial unique index ensures
      // is at most 0 — but this defends against future schema changes).
      const others = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
           FROM operators
          WHERE role = 'owner' AND status = 'active' AND id <> $1`,
        [operatorId],
      );
      if ((others.rows[0]?.count ?? '0') === '0') {
        throw new CannotDeactivateSoleOwnerError();
      }
    }
    const result = await client.query<OperatorRow>(
      `UPDATE operators SET status = 'archived'
        WHERE id = $1
        RETURNING ${OPERATOR_COLUMNS}`,
      [operatorId],
    );
    const row = result.rows[0];
    if (!row) throw new OperatorNotFoundError(operatorId);
    return rowToOperator(row);
  });
}

export class TransferOwnershipMismatchError extends Error {
  constructor(reason: string) {
    super(`transferOwnership refused: ${reason}`);
    this.name = 'TransferOwnershipMismatchError';
  }
}

// Atomically demote the current owner + promote the target to owner.
// The operators_one_owner_per_tenant partial-unique-index normally
// guards against having two owners; this transaction works around it
// by demoting first within the same tx so the partial index's
// constraint is respected at COMMIT time. Both rows are RLS-scoped
// to the current tenant.
//
// Refuses if:
//   - target operator does not exist
//   - target operator is not active
//   - current owner does not match `currentOwnerId` (race protection;
//     caller must observe their own ownership before invoking)
export async function transferOwnership(
  tenantId: TenantId,
  args: {
    readonly currentOwnerId: OperatorId;
    readonly targetOperatorId: OperatorId;
    readonly demotedRole: OperatorRole;
  },
): Promise<{ readonly demoted: Operator; readonly promoted: Operator }> {
  if (args.demotedRole === 'owner') {
    throw new TransferOwnershipMismatchError('demotedRole cannot be owner');
  }
  return withTenant(tenantId, async (client) => {
    await client.query('BEGIN');
    try {
      // Verify the current owner is who the caller thinks. Lock the row
      // so a concurrent transfer waits.
      const currentResult = await client.query<OperatorRow>(
        `SELECT ${OPERATOR_COLUMNS}
           FROM operators
          WHERE id = $1
            FOR UPDATE`,
        [args.currentOwnerId],
      );
      const currentRow = currentResult.rows[0];
      if (!currentRow) {
        throw new OperatorNotFoundError(args.currentOwnerId);
      }
      if (currentRow.role !== 'owner' || currentRow.status !== 'active') {
        throw new TransferOwnershipMismatchError(
          'the current owner is no longer active or not an owner',
        );
      }

      const targetResult = await client.query<OperatorRow>(
        `SELECT ${OPERATOR_COLUMNS}
           FROM operators
          WHERE id = $1
            FOR UPDATE`,
        [args.targetOperatorId],
      );
      const targetRow = targetResult.rows[0];
      if (!targetRow) {
        throw new OperatorNotFoundError(args.targetOperatorId);
      }
      if (targetRow.status !== 'active') {
        throw new TransferOwnershipMismatchError('target operator is not active');
      }

      // Demote first so the partial-unique-index has zero owners
      // momentarily within the tx, then promote target to owner.
      // Postgres evaluates uniqueness at statement time on this kind of
      // partial index; running both in the same statement order works.
      const demoteResult = await client.query<OperatorRow>(
        `UPDATE operators SET role = $1 WHERE id = $2
         RETURNING ${OPERATOR_COLUMNS}`,
        [args.demotedRole, args.currentOwnerId],
      );
      const promoteResult = await client.query<OperatorRow>(
        `UPDATE operators SET role = 'owner' WHERE id = $1
         RETURNING ${OPERATOR_COLUMNS}`,
        [args.targetOperatorId],
      );
      await client.query('COMMIT');
      const demoted = demoteResult.rows[0];
      const promoted = promoteResult.rows[0];
      if (!demoted || !promoted) {
        throw new Error('transferOwnership returned no rows');
      }
      return { demoted: rowToOperator(demoted), promoted: rowToOperator(promoted) };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    }
  });
}
