// Tenant policies persistence. Per-tenant conversational config that
// the operator agent proposes and the operator approves; once approved,
// the outbound shipper applies it here, and the hypervisor consults
// it on every subsequent agent action.
//
// Tenant-scoped via RLS. The PK is (tenant_id, key); upsert semantics
// on apply.

import type { TenantId } from '../domain/types.js';
import type { ActionId } from './actions.js';
import { withTenant } from './tenant-context.js';

export interface TenantPolicy {
  readonly tenantId: TenantId;
  readonly key: string;
  readonly value: Readonly<Record<string, unknown>>;
  readonly setByActionId: ActionId | null;
  readonly setAt: Date;
  readonly notes: string | null;
}

interface Row {
  readonly tenant_id: string;
  readonly key: string;
  readonly value: Record<string, unknown>;
  readonly set_by_action_id: string | null;
  readonly set_at: Date;
  readonly notes: string | null;
}

function rowToPolicy(row: Row): TenantPolicy {
  return {
    tenantId: row.tenant_id as TenantId,
    key: row.key,
    value: row.value,
    setByActionId: row.set_by_action_id ? (row.set_by_action_id as ActionId) : null,
    setAt: row.set_at,
    notes: row.notes,
  };
}

export interface ApplyPolicyArgs {
  readonly key: string;
  readonly value: Readonly<Record<string, unknown>>;
  readonly setByActionId?: ActionId | null;
  readonly notes?: string | null;
}

// Upsert a policy. Re-applying the same key replaces the value and
// updates the audit trail (set_by_action_id, set_at).
export async function applyTenantPolicy(
  tenantId: TenantId,
  args: ApplyPolicyArgs,
): Promise<TenantPolicy> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `INSERT INTO tenant_policies (tenant_id, key, value, set_by_action_id, set_at, notes)
       VALUES ($1, $2, $3, $4, now(), $5)
       ON CONFLICT (tenant_id, key) DO UPDATE
         SET value = EXCLUDED.value,
             set_by_action_id = EXCLUDED.set_by_action_id,
             set_at = EXCLUDED.set_at,
             notes = EXCLUDED.notes
       RETURNING tenant_id, key, value, set_by_action_id, set_at, notes`,
      [tenantId, args.key, args.value, args.setByActionId ?? null, args.notes ?? null],
    );
    const row = result.rows[0];
    if (!row) throw new Error('applyTenantPolicy returned no row');
    return rowToPolicy(row);
  });
}

export async function listTenantPolicies(tenantId: TenantId): Promise<readonly TenantPolicy[]> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT tenant_id, key, value, set_by_action_id, set_at, notes
         FROM tenant_policies
        ORDER BY key ASC`,
    );
    return result.rows.map(rowToPolicy);
  });
}

export async function getTenantPolicy(
  tenantId: TenantId,
  key: string,
): Promise<TenantPolicy | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT tenant_id, key, value, set_by_action_id, set_at, notes
         FROM tenant_policies WHERE key = $1`,
      [key],
    );
    const row = result.rows[0];
    return row ? rowToPolicy(row) : null;
  });
}
