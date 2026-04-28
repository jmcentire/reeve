// Gmail polling orchestration. Three concerns, separated for testability:
//   1. listTenantsWithVendor — privileged cross-tenant query
//   2. shouldPollNow — pure backoff predicate
//   3. pollAllTenantsForEmail — the cycle handler that runs once per
//      scheduler tick
//
// The actual scheduler (pg-boss cron) lives in scheduler.ts and is not
// imported here — keeping this module pg-boss-free means tests can run
// the orchestration without booting pg-boss.

import type { InboundEmailFetcher } from '../adapters/email/inbound-interface.js';
import type { TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import { getAuthPool } from '../persistence/auth-pool.js';
import { getPollingState } from '../persistence/tenant-polling-state.js';
import type { PollingState } from '../persistence/tenant-polling-state.js';
import { ingestEmail } from './email-ingest.js';

const CHANNEL = 'gmail_inbound';
const VENDOR = 'google';

// Maximum minutes between polls for a failing tenant. With 2^N growth,
// at consecutive_errors=5 the wait is 32 → capped to 30 min. A tenant
// that's been failing for hours still gets one poll attempt every 30 min,
// which is enough to recover quickly when the underlying problem clears.
const BACKOFF_CAP_MINUTES = 30;

export interface PollAllArgs {
  readonly fetcher: InboundEmailFetcher;
}

export interface PollAllResult {
  readonly tenantsConsidered: number;
  readonly tenantsPolled: number;
  readonly tenantsSkipped: number;
  readonly totalIngested: number;
  readonly totalDuplicates: number;
  readonly errors: ReadonlyArray<{ tenantId: TenantId; error: string }>;
}

// Returns the set of tenant IDs that have a credential row for the given
// (vendor, key). Privileged path — bypasses RLS so a single query covers
// all tenants. Used by the polling cycle to know which tenants to consider.
export async function listTenantsWithVendor(
  vendor: string,
  credentialKey: string,
): Promise<readonly TenantId[]> {
  const result = await getAuthPool().query<{ tenant_id: string }>(
    `SELECT DISTINCT tenant_id
       FROM signet_vault_stub
      WHERE vendor = $1 AND credential_key = $2`,
    [vendor, credentialKey],
  );
  return result.rows.map((r) => r.tenant_id as TenantId);
}

// Pure predicate. Decides whether to poll a tenant given its current
// polling state. Returns true for tenants that have never polled, or are
// healthy, or whose backoff window has elapsed.
export function shouldPollNow(state: PollingState | null, now: Date = new Date()): boolean {
  if (!state) return true;
  if (state.consecutiveErrors === 0) return true;
  // Defensive: if errors are recorded but we lost lastErrorAt, allow a poll.
  if (!state.lastErrorAt) return true;

  const backoffMinutes = Math.min(2 ** state.consecutiveErrors, BACKOFF_CAP_MINUTES);
  const eligibleAt = state.lastErrorAt.getTime() + backoffMinutes * 60_000;
  return now.getTime() >= eligibleAt;
}

// Run one polling cycle across all tenants with Gmail credentials.
// Designed to be invoked by the scheduler every 60s; safe to invoke
// concurrently because ingestEmail is idempotent at the database level.
export async function pollAllTenantsForEmail(args: PollAllArgs): Promise<PollAllResult> {
  const tenantIds = await listTenantsWithVendor(VENDOR, 'oauth_access_token');
  let tenantsPolled = 0;
  let tenantsSkipped = 0;
  let totalIngested = 0;
  let totalDuplicates = 0;
  const errors: Array<{ tenantId: TenantId; error: string }> = [];

  for (const tenantId of tenantIds) {
    const state = await getPollingState(tenantId, VENDOR, CHANNEL);
    if (!shouldPollNow(state)) {
      tenantsSkipped += 1;
      continue;
    }
    try {
      const result = await ingestEmail({ tenantId, fetcher: args.fetcher });
      tenantsPolled += 1;
      totalIngested += result.inserted;
      totalDuplicates += result.duplicates;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn({ tenantId, err: msg }, 'gmail polling cycle: tenant failed');
      errors.push({ tenantId, error: msg });
    }
  }

  return {
    tenantsConsidered: tenantIds.length,
    tenantsPolled,
    tenantsSkipped,
    totalIngested,
    totalDuplicates,
    errors,
  };
}
