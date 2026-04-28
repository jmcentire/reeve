// Operator persistence. Most operations require tenant context; the email
// lookup that supports magic-link auth uses the privileged auth pool to
// bypass RLS (the pre-auth lookup happens before tenant context is known).

import type { Operator, OperatorId, OperatorStatus, TenantId } from '../domain/types.js';
import { operatorId as toOperatorId, tenantId as toTenantId } from '../domain/types.js';
import { getAuthPool } from './auth-pool.js';
import { withTenant } from './tenant-context.js';

interface OperatorRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly email: string;
  readonly display_name: string;
  readonly status: OperatorStatus;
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
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface CreateOperatorInput {
  readonly email: string;
  readonly displayName: string;
  readonly status?: OperatorStatus;
}

export async function createOperator(
  tenantId: TenantId,
  input: CreateOperatorInput,
): Promise<Operator> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<OperatorRow>(
      `INSERT INTO operators (tenant_id, email, display_name, status)
       VALUES ($1, $2, $3, COALESCE($4, 'invited'))
       RETURNING id, tenant_id, email, display_name, status, created_at, updated_at`,
      [tenantId, input.email, input.displayName, input.status ?? null],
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
      `SELECT id, tenant_id, email, display_name, status, created_at, updated_at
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
      `SELECT id, tenant_id, email, display_name, status, created_at, updated_at
         FROM operators
        WHERE status = 'active'
        ORDER BY created_at ASC`,
    );
    return result.rows.map(rowToOperator);
  });
}

// PRIVILEGED. Looks up an operator by email without tenant context. Used
// only by the magic-link auth flow. Production deployments should restrict
// the auth-pool role's access to this single query path.
export async function lookupOperatorByEmail(email: string): Promise<Operator | null> {
  const result = await getAuthPool().query<OperatorRow>(
    `SELECT id, tenant_id, email, display_name, status, created_at, updated_at
       FROM operators
      WHERE email = $1
        AND status <> 'archived'`,
    [email],
  );
  const row = result.rows[0];
  return row ? rowToOperator(row) : null;
}
