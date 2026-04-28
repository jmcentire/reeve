// Calendar polling orchestration. Mirrors poll-gmail.ts:
//   - listTenantsWithVendor lives in poll-gmail.ts and is reused here
//     (same query, same vendor key for now).
//   - shouldPollNow is also reused — the backoff predicate is channel-
//     agnostic.
//   - pollAllTenantsForCalendar is the cycle handler the scheduler runs
//     once per tick.

import type { CalendarFetcher } from '../adapters/calendar/inbound-interface.js';
import type { TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import { getPollingState } from '../persistence/tenant-polling-state.js';
import { CALENDAR_CHANNEL, ingestCalendar } from './calendar-ingest.js';
import { listTenantsWithVendor, shouldPollNow } from './poll-gmail.js';

const VENDOR = 'google';

export interface PollAllCalendarArgs {
  readonly fetcher: CalendarFetcher;
}

export interface PollAllCalendarResult {
  readonly tenantsConsidered: number;
  readonly tenantsPolled: number;
  readonly tenantsSkipped: number;
  readonly totalInserted: number;
  readonly totalUpdated: number;
  readonly errors: ReadonlyArray<{ tenantId: TenantId; error: string }>;
}

export async function pollAllTenantsForCalendar(
  args: PollAllCalendarArgs,
): Promise<PollAllCalendarResult> {
  const tenantIds = await listTenantsWithVendor(VENDOR, 'oauth_access_token');
  let tenantsPolled = 0;
  let tenantsSkipped = 0;
  let totalInserted = 0;
  let totalUpdated = 0;
  const errors: Array<{ tenantId: TenantId; error: string }> = [];

  for (const tenantId of tenantIds) {
    const state = await getPollingState(tenantId, VENDOR, CALENDAR_CHANNEL);
    if (!shouldPollNow(state)) {
      tenantsSkipped += 1;
      continue;
    }
    try {
      const result = await ingestCalendar({ tenantId, fetcher: args.fetcher });
      tenantsPolled += 1;
      totalInserted += result.inserted;
      totalUpdated += result.updated;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn({ tenantId, err: msg }, 'calendar polling cycle: tenant failed');
      errors.push({ tenantId, error: msg });
    }
  }

  return {
    tenantsConsidered: tenantIds.length,
    tenantsPolled,
    tenantsSkipped,
    totalInserted,
    totalUpdated,
    errors,
  };
}
