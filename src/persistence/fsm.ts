// FSM (Field Service Management) correlation persistence. Per-tenant,
// RLS-scoped via withTenant. The actual API credentials live in
// Signet vault keyed by (tenant, vendor, credentialKey); these
// helpers track the relationship between Reeve customers/bookings
// and FSM customers/jobs plus the connection metadata.

import type { TenantId } from '../domain/types.js';
import { withTenant } from './tenant-context.js';

export type FsmProviderName = 'housecallpro' | 'jobber';
export type FsmAuthMode = 'api_key' | 'oauth_bearer';
export type FsmJobSyncStatus = 'pending' | 'synced' | 'failed' | 'reconciled';

export type FsmConnection = {
  readonly tenantId: string;
  readonly fsmProvider: FsmProviderName;
  readonly authMode: FsmAuthMode;
  readonly webhookSecretHint: string | null;
  readonly connectedBy: string | null;
  readonly connectedAt: Date;
  readonly disconnectedAt: Date | null;
  readonly active: boolean;
};

export type FsmCustomerLink = {
  readonly reeveCustomerId: string;
  readonly tenantId: string;
  readonly fsmProvider: FsmProviderName;
  readonly fsmCustomerId: string;
  readonly lastSyncedAt: Date | null;
  readonly createdAt: Date;
};

export type FsmJobLink = {
  readonly reeveBookingId: string | null;
  readonly tenantId: string;
  readonly fsmProvider: FsmProviderName;
  readonly fsmJobId: string;
  readonly lastSyncedAt: Date | null;
  readonly syncStatus: FsmJobSyncStatus;
  readonly lastStatus: string | null;
  readonly lastSyncError: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

let failNextLinkCustomerToFsm: Error | undefined;
let failNextLinkJobToFsm: Error | undefined;

// Test-only fault injection for post-dispatch correlation writes. These
// simulate HCP returning success followed by a local database failure.
export function __test_failNextLinkCustomerToFsm(error: Error): void {
  failNextLinkCustomerToFsm = error;
}

export function __test_failNextLinkJobToFsm(error: Error): void {
  failNextLinkJobToFsm = error;
}

export function __test_resetFsmLinkFaults(): void {
  failNextLinkCustomerToFsm = undefined;
  failNextLinkJobToFsm = undefined;
}

export async function upsertFsmConnection(
  tenantId: TenantId,
  args: {
    readonly fsmProvider: FsmProviderName;
    readonly authMode: FsmAuthMode;
    readonly webhookSecretHint?: string;
    readonly connectedBy?: string;
  },
): Promise<FsmConnection> {
  return withTenant(tenantId, async (client) => {
    const r = await client.query<{
      tenant_id: string;
      fsm_provider: FsmProviderName;
      auth_mode: FsmAuthMode;
      webhook_secret_hint: string | null;
      connected_by: string | null;
      connected_at: Date;
      disconnected_at: Date | null;
      active: boolean;
    }>(
      `INSERT INTO fsm_connections
         (tenant_id, fsm_provider, auth_mode, webhook_secret_hint, connected_by, connected_at, active)
       VALUES ($1, $2, $3, $4, $5, now(), true)
       ON CONFLICT (tenant_id) DO UPDATE
         SET fsm_provider = EXCLUDED.fsm_provider,
             auth_mode = EXCLUDED.auth_mode,
             webhook_secret_hint = EXCLUDED.webhook_secret_hint,
             connected_by = EXCLUDED.connected_by,
             connected_at = now(),
             disconnected_at = NULL,
             active = true
       RETURNING tenant_id, fsm_provider, auth_mode, webhook_secret_hint,
                 connected_by, connected_at, disconnected_at, active`,
      [
        tenantId,
        args.fsmProvider,
        args.authMode,
        args.webhookSecretHint ?? null,
        args.connectedBy ?? null,
      ],
    );
    const row = r.rows[0];
    if (!row) throw new Error('fsm_connections insert returned no row');
    return {
      tenantId: row.tenant_id,
      fsmProvider: row.fsm_provider,
      authMode: row.auth_mode,
      webhookSecretHint: row.webhook_secret_hint,
      connectedBy: row.connected_by,
      connectedAt: row.connected_at,
      disconnectedAt: row.disconnected_at,
      active: row.active,
    };
  });
}

export async function getFsmConnection(tenantId: TenantId): Promise<FsmConnection | null> {
  return withTenant(tenantId, async (client) => {
    const r = await client.query<{
      tenant_id: string;
      fsm_provider: FsmProviderName;
      auth_mode: FsmAuthMode;
      webhook_secret_hint: string | null;
      connected_by: string | null;
      connected_at: Date;
      disconnected_at: Date | null;
      active: boolean;
    }>(
      `SELECT tenant_id, fsm_provider, auth_mode, webhook_secret_hint,
              connected_by, connected_at, disconnected_at, active
         FROM fsm_connections
        WHERE tenant_id = $1 AND active = true`,
      [tenantId],
    );
    const row = r.rows[0];
    if (!row) return null;
    return {
      tenantId: row.tenant_id,
      fsmProvider: row.fsm_provider,
      authMode: row.auth_mode,
      webhookSecretHint: row.webhook_secret_hint,
      connectedBy: row.connected_by,
      connectedAt: row.connected_at,
      disconnectedAt: row.disconnected_at,
      active: row.active,
    };
  });
}

export async function disconnectFsm(tenantId: TenantId): Promise<void> {
  await withTenant(tenantId, async (client) => {
    await client.query(
      `UPDATE fsm_connections
          SET active = false, disconnected_at = now()
        WHERE tenant_id = $1 AND active = true`,
      [tenantId],
    );
  });
}

// Customer correlation
export async function linkCustomerToFsm(
  tenantId: TenantId,
  args: {
    readonly reeveCustomerId: string;
    readonly fsmProvider: FsmProviderName;
    readonly fsmCustomerId: string;
  },
): Promise<void> {
  if (failNextLinkCustomerToFsm) {
    const error = failNextLinkCustomerToFsm;
    failNextLinkCustomerToFsm = undefined;
    throw error;
  }
  await withTenant(tenantId, async (client) => {
    await client.query(
      `INSERT INTO fsm_customers
         (reeve_customer_id, tenant_id, fsm_provider, fsm_customer_id, last_synced_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (tenant_id, fsm_provider, fsm_customer_id) DO UPDATE
         SET reeve_customer_id = EXCLUDED.reeve_customer_id,
             last_synced_at = now()`,
      [args.reeveCustomerId, tenantId, args.fsmProvider, args.fsmCustomerId],
    );
  });
}

export async function findFsmCustomerByReeveId(
  tenantId: TenantId,
  args: { readonly fsmProvider: FsmProviderName; readonly reeveCustomerId: string },
): Promise<FsmCustomerLink | null> {
  return withTenant(tenantId, async (client) => {
    const r = await client.query<{
      reeve_customer_id: string;
      tenant_id: string;
      fsm_provider: FsmProviderName;
      fsm_customer_id: string;
      last_synced_at: Date | null;
      created_at: Date;
    }>(
      `SELECT reeve_customer_id, tenant_id, fsm_provider, fsm_customer_id,
              last_synced_at, created_at
         FROM fsm_customers
        WHERE tenant_id = $1 AND fsm_provider = $2 AND reeve_customer_id = $3
        LIMIT 1`,
      [tenantId, args.fsmProvider, args.reeveCustomerId],
    );
    const row = r.rows[0];
    if (!row) return null;
    return {
      reeveCustomerId: row.reeve_customer_id,
      tenantId: row.tenant_id,
      fsmProvider: row.fsm_provider,
      fsmCustomerId: row.fsm_customer_id,
      lastSyncedAt: row.last_synced_at,
      createdAt: row.created_at,
    };
  });
}

// Job correlation
export async function linkJobToFsm(
  tenantId: TenantId,
  args: {
    readonly reeveBookingId: string | null;
    readonly fsmProvider: FsmProviderName;
    readonly fsmJobId: string;
    readonly syncStatus: FsmJobSyncStatus;
    readonly lastStatus?: string;
    readonly lastSyncError?: string;
  },
): Promise<void> {
  if (failNextLinkJobToFsm) {
    const error = failNextLinkJobToFsm;
    failNextLinkJobToFsm = undefined;
    throw error;
  }
  await withTenant(tenantId, async (client) => {
    await client.query(
      `INSERT INTO fsm_jobs
         (reeve_booking_id, tenant_id, fsm_provider, fsm_job_id,
          last_synced_at, sync_status, last_status, last_sync_error,
          updated_at)
       VALUES ($1, $2, $3, $4, now(), $5, $6, $7, now())
       ON CONFLICT (tenant_id, fsm_provider, fsm_job_id) DO UPDATE
         SET reeve_booking_id = COALESCE(EXCLUDED.reeve_booking_id, fsm_jobs.reeve_booking_id),
             last_synced_at = now(),
             sync_status = EXCLUDED.sync_status,
             last_status = EXCLUDED.last_status,
             last_sync_error = EXCLUDED.last_sync_error,
             updated_at = now()`,
      [
        args.reeveBookingId,
        tenantId,
        args.fsmProvider,
        args.fsmJobId,
        args.syncStatus,
        args.lastStatus ?? null,
        args.lastSyncError ?? null,
      ],
    );
  });
}

export async function findFsmJobByVendorId(
  tenantId: TenantId,
  args: { readonly fsmProvider: FsmProviderName; readonly fsmJobId: string },
): Promise<FsmJobLink | null> {
  return withTenant(tenantId, async (client) => {
    const r = await client.query<{
      reeve_booking_id: string | null;
      tenant_id: string;
      fsm_provider: FsmProviderName;
      fsm_job_id: string;
      last_synced_at: Date | null;
      sync_status: FsmJobSyncStatus;
      last_status: string | null;
      last_sync_error: string | null;
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT reeve_booking_id, tenant_id, fsm_provider, fsm_job_id,
              last_synced_at, sync_status, last_status, last_sync_error,
              created_at, updated_at
         FROM fsm_jobs
        WHERE tenant_id = $1 AND fsm_provider = $2 AND fsm_job_id = $3
        LIMIT 1`,
      [tenantId, args.fsmProvider, args.fsmJobId],
    );
    const row = r.rows[0];
    if (!row) return null;
    return {
      reeveBookingId: row.reeve_booking_id,
      tenantId: row.tenant_id,
      fsmProvider: row.fsm_provider,
      fsmJobId: row.fsm_job_id,
      lastSyncedAt: row.last_synced_at,
      syncStatus: row.sync_status,
      lastStatus: row.last_status,
      lastSyncError: row.last_sync_error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  });
}
