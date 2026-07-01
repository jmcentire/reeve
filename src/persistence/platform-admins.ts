// Platform-admin (super-admin) membership. SECURITY-CRITICAL.
//
// A platform admin is a SERVER-PROVISIONED fact: a row in platform_admins
// keyed to a verified operator id. It is never inferred from a request or a
// self-asserted email (DeepSec SEQ1). Membership is granted out-of-band via
// ops/scripts/grant-platform-admin.ts; the /admin gate
// (src/web/admin/platform-admin.ts) checks it here.
//
// Read path (the gate) goes through the BYPASSRLS auth pool: platform_admins
// is a platform-level table with no tenant_id, mirroring operator_sessions /
// magic_links. The auth pool has SELECT only (REEVE_AUTH_TABLE_GRANTS) —
// writes are an owner-level provisioning operation and take an explicit
// privileged client, so the runtime auth path can never self-grant.

import type pg from 'pg';
import { type OperatorId, operatorId as toOperatorId } from '../domain/types.js';
import { getAuthPool } from './auth-pool.js';

// The gate predicate. True iff the operator has a provisioned platform_admins
// row. Fail-closed: no row (or empty table) → false.
export async function isPlatformAdmin(operatorId: OperatorId): Promise<boolean> {
  const result = await getAuthPool().query<{ is_admin: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM platform_admins WHERE operator_id = $1) AS is_admin',
    [operatorId],
  );
  return result.rows[0]?.is_admin ?? false;
}

export interface PlatformAdminRow {
  readonly operatorId: OperatorId;
  readonly grantedAt: Date;
  readonly grantedBy: string | null;
  readonly note: string | null;
}

// Provision platform-admin authority for an operator. Takes an explicit
// privileged (owner-level) client — NOT the runtime auth pool — so this can
// only be driven from ops tooling or tests, never the request path.
// Idempotent.
export async function grantPlatformAdmin(
  client: pg.PoolClient,
  operatorId: OperatorId,
  grantedBy?: string,
  note?: string,
): Promise<void> {
  await client.query(
    `INSERT INTO platform_admins (operator_id, granted_by, note)
       VALUES ($1, $2, $3)
     ON CONFLICT (operator_id) DO NOTHING`,
    [operatorId, grantedBy ?? null, note ?? null],
  );
}

// Revoke platform-admin authority. Owner-level client, as with grant.
export async function revokePlatformAdmin(
  client: pg.PoolClient,
  operatorId: OperatorId,
): Promise<void> {
  await client.query('DELETE FROM platform_admins WHERE operator_id = $1', [operatorId]);
}

export async function listPlatformAdmins(
  client: pg.PoolClient,
): Promise<readonly PlatformAdminRow[]> {
  const result = await client.query<{
    operator_id: string;
    granted_at: Date;
    granted_by: string | null;
    note: string | null;
  }>(
    `SELECT operator_id, granted_at, granted_by, note
       FROM platform_admins
      ORDER BY granted_at`,
  );
  return result.rows.map((r) => ({
    operatorId: toOperatorId(r.operator_id),
    grantedAt: r.granted_at,
    grantedBy: r.granted_by,
    note: r.note,
  }));
}
