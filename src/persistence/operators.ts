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
