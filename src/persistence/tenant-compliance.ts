// Per-tenant compliance component activation. Records which
// components are active, pending operator action, suspended, or
// deprecated for a given tenant. The component declarations
// themselves live in src/compliance/registry.ts; this module is the
// I/O layer for the activation state.

import type { ComplianceComponentState } from '../domain/compliance.js';
import type { TenantId } from '../domain/types.js';
import { withTenant } from './tenant-context.js';

export interface TenantComplianceComponent {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly componentId: string;
  readonly state: ComplianceComponentState;
  readonly operatorConfig: Readonly<Record<string, unknown>>;
  readonly activatedAt: Date | null;
  readonly suspendedAt: Date | null;
  readonly notes: string | null;
}

interface Row {
  readonly id: string;
  readonly tenant_id: string;
  readonly component_id: string;
  readonly state: ComplianceComponentState;
  readonly operator_config: Record<string, unknown>;
  readonly activated_at: Date | null;
  readonly suspended_at: Date | null;
  readonly notes: string | null;
}

const COLUMNS =
  'id, tenant_id, component_id, state, operator_config, activated_at, suspended_at, notes';

function rowToComponent(row: Row): TenantComplianceComponent {
  return {
    id: row.id,
    tenantId: row.tenant_id as TenantId,
    componentId: row.component_id,
    state: row.state,
    operatorConfig: row.operator_config,
    activatedAt: row.activated_at,
    suspendedAt: row.suspended_at,
    notes: row.notes,
  };
}

export interface ActivateComponentArgs {
  readonly componentId: string;
  // Optional operator-side configuration captured at activation time
  // (e.g., for state-licensing: { license_number, jurisdiction }).
  readonly operatorConfig?: Readonly<Record<string, unknown>>;
  // If the component declares operator-side actions that block
  // activation, the caller passes 'pending_operator_action'; the
  // framework upgrades to 'active' once the action resolves.
  readonly initialState?: ComplianceComponentState;
}

// Idempotent activation. Re-activating a component already in the
// requested state is a no-op; transitioning a suspended component
// back to active reuses the same row.
export async function activateComponentForTenant(
  tenantId: TenantId,
  args: ActivateComponentArgs,
): Promise<TenantComplianceComponent> {
  const desiredState: ComplianceComponentState = args.initialState ?? 'active';
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `INSERT INTO tenant_compliance_components (
          tenant_id, component_id, state, operator_config,
          activated_at, suspended_at
        )
        VALUES (
          $1, $2, $3, $4,
          CASE WHEN $3 = 'active' THEN now() ELSE NULL END,
          NULL
        )
        ON CONFLICT (tenant_id, component_id) DO UPDATE
          SET state = EXCLUDED.state,
              operator_config = EXCLUDED.operator_config,
              activated_at = CASE
                WHEN EXCLUDED.state = 'active' AND tenant_compliance_components.activated_at IS NULL
                  THEN now()
                ELSE tenant_compliance_components.activated_at
              END,
              suspended_at = NULL
        RETURNING ${COLUMNS}`,
      [tenantId, args.componentId, desiredState, args.operatorConfig ?? {}],
    );
    const row = result.rows[0];
    if (!row) throw new Error('activateComponentForTenant: no row returned');
    return rowToComponent(row);
  });
}

export async function suspendComponentForTenant(
  tenantId: TenantId,
  componentId: string,
  reason: string,
): Promise<TenantComplianceComponent | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `UPDATE tenant_compliance_components
          SET state = 'suspended',
              suspended_at = now(),
              notes = $3
        WHERE tenant_id = $1
          AND component_id = $2
        RETURNING ${COLUMNS}`,
      [tenantId, componentId, reason],
    );
    const row = result.rows[0];
    return row ? rowToComponent(row) : null;
  });
}

// Returns every component activation row for the tenant in any
// non-inactive state. The outbound shipper consults this to know
// which compliance gates to enforce on each send.
export async function listActiveComponentsForTenant(
  tenantId: TenantId,
): Promise<readonly TenantComplianceComponent[]> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT ${COLUMNS}
         FROM tenant_compliance_components
        WHERE state = 'active'
        ORDER BY component_id`,
    );
    return result.rows.map(rowToComponent);
  });
}

export async function getComponentForTenant(
  tenantId: TenantId,
  componentId: string,
): Promise<TenantComplianceComponent | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT ${COLUMNS}
         FROM tenant_compliance_components
        WHERE component_id = $1`,
      [componentId],
    );
    const row = result.rows[0];
    return row ? rowToComponent(row) : null;
  });
}

export async function isComponentActive(tenantId: TenantId, componentId: string): Promise<boolean> {
  const component = await getComponentForTenant(tenantId, componentId);
  return component?.state === 'active';
}
