// Per-tenant polling cursor + error state. Used by the inbound polling
// pipeline to remember "last fetched" position per (tenant, vendor,
// channel).

import type { TenantId } from '../domain/types.js';
import { withTenant } from './tenant-context.js';

export interface PollingState {
  readonly tenantId: TenantId;
  readonly vendor: string;
  readonly channel: string;
  readonly cursor: string | null;
  readonly lastPolledAt: Date | null;
  readonly lastError: string | null;
  readonly lastErrorAt: Date | null;
  readonly consecutiveErrors: number;
}

interface Row {
  readonly tenant_id: string;
  readonly vendor: string;
  readonly channel: string;
  readonly cursor: string | null;
  readonly last_polled_at: Date | null;
  readonly last_error: string | null;
  readonly last_error_at: Date | null;
  readonly consecutive_errors: number;
}

function rowToState(row: Row): PollingState {
  return {
    tenantId: row.tenant_id as TenantId,
    vendor: row.vendor,
    channel: row.channel,
    cursor: row.cursor,
    lastPolledAt: row.last_polled_at,
    lastError: row.last_error,
    lastErrorAt: row.last_error_at,
    consecutiveErrors: row.consecutive_errors,
  };
}

export async function getPollingState(
  tenantId: TenantId,
  vendor: string,
  channel: string,
): Promise<PollingState | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT tenant_id, vendor, channel, cursor, last_polled_at,
              last_error, last_error_at, consecutive_errors
         FROM tenant_polling_state
        WHERE vendor = $1 AND channel = $2`,
      [vendor, channel],
    );
    const row = result.rows[0];
    return row ? rowToState(row) : null;
  });
}

export async function recordPollingSuccess(
  tenantId: TenantId,
  vendor: string,
  channel: string,
  cursor: string,
): Promise<void> {
  await withTenant(tenantId, async (client) => {
    await client.query(
      `INSERT INTO tenant_polling_state
          (tenant_id, vendor, channel, cursor, last_polled_at,
           last_error, last_error_at, consecutive_errors)
       VALUES ($1, $2, $3, $4, now(), NULL, NULL, 0)
       ON CONFLICT (tenant_id, vendor, channel) DO UPDATE
         SET cursor = EXCLUDED.cursor,
             last_polled_at = EXCLUDED.last_polled_at,
             last_error = NULL,
             last_error_at = NULL,
             consecutive_errors = 0`,
      [tenantId, vendor, channel, cursor],
    );
  });
}

export async function recordPollingFailure(
  tenantId: TenantId,
  vendor: string,
  channel: string,
  error: string,
): Promise<void> {
  await withTenant(tenantId, async (client) => {
    await client.query(
      `INSERT INTO tenant_polling_state
          (tenant_id, vendor, channel, last_error, last_error_at, consecutive_errors)
       VALUES ($1, $2, $3, $4, now(), 1)
       ON CONFLICT (tenant_id, vendor, channel) DO UPDATE
         SET last_error = EXCLUDED.last_error,
             last_error_at = EXCLUDED.last_error_at,
             consecutive_errors = tenant_polling_state.consecutive_errors + 1`,
      [tenantId, vendor, channel, error.slice(0, 1000)],
    );
  });
}
