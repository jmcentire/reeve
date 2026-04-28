// Integration tests for the calendar polling cycle handler. Mirrors the
// gmail polling test — set-based assertions on tenants we created, robust
// to any leaked rows from prior runs.

import { afterAll, describe, expect, it } from 'vitest';
import type {
  CalendarEvent,
  CalendarFetcher,
  FetchCalendarArgs,
  FetchCalendarResult,
} from '../../../src/adapters/calendar/inbound-interface.js';
import type { TenantId } from '../../../src/domain/types.js';
import { CALENDAR_CHANNEL } from '../../../src/jobs/calendar-ingest.js';
import { pollAllTenantsForCalendar } from '../../../src/jobs/poll-calendar.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import {
  getPollingState,
  recordPollingFailure,
} from '../../../src/persistence/tenant-polling-state.js';
import { getSignet } from '../../../src/signet/stub.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

async function giveTenantGoogleCreds(tenantId: TenantId): Promise<void> {
  const signet = getSignet();
  await signet.put({
    tenantId,
    vendor: 'google',
    credentialKey: 'oauth_access_token',
    value: 'fake-access-token',
  });
  await signet.put({
    tenantId,
    vendor: 'google',
    credentialKey: 'oauth_refresh_token',
    value: 'fake-refresh-token',
  });
}

class StaticFetcher implements CalendarFetcher {
  readonly vendor = 'google';
  fetchedFor: string[] = [];
  constructor(
    private readonly buildBatch: (tenantId: string) => {
      events: readonly CalendarEvent[];
      nextCursor: string;
    },
  ) {}
  async fetch(args: FetchCalendarArgs): Promise<FetchCalendarResult> {
    this.fetchedFor.push(args.tenantId as string);
    const batch = this.buildBatch(args.tenantId as string);
    return { events: batch.events, nextCursor: batch.nextCursor, hasMore: false };
  }
}

function buildEvent(externalId: string): CalendarEvent {
  return {
    externalId,
    externalCalendarId: 'primary',
    summary: 'Visit',
    description: null,
    location: null,
    startsAt: new Date('2026-05-01T15:00:00Z'),
    endsAt: new Date('2026-05-01T16:00:00Z'),
    isAllDay: false,
    organizerEmail: 'op@example.com',
    attendeeEmails: ['bob@customer.example'],
    status: 'confirmed',
    vendorUpdatedAt: new Date('2026-04-28T18:00:00Z'),
    raw: {},
  };
}

describe('pollAllTenantsForCalendar', () => {
  it('polls a healthy tenant and records ingestion', async () => {
    const t = await createTestTenant('cal-healthy');
    await giveTenantGoogleCreds(t.id);

    const fetcher = new StaticFetcher((tid) => ({
      events: [buildEvent(`${tid.slice(0, 4)}-evt-1`)],
      nextCursor: '2026-04-28T18:30:00.000Z',
    }));
    await pollAllTenantsForCalendar({ fetcher });

    expect(fetcher.fetchedFor.filter((id) => id === t.id)).toHaveLength(1);

    const state = await getPollingState(t.id, 'google', CALENDAR_CHANNEL);
    expect(state?.cursor).toBe('2026-04-28T18:30:00.000Z');
    expect(state?.consecutiveErrors).toBe(0);
  });

  it('skips a tenant inside its calendar-channel backoff window', async () => {
    const t = await createTestTenant('cal-backoff');
    await giveTenantGoogleCreds(t.id);
    await recordPollingFailure(t.id, 'google', CALENDAR_CHANNEL, 'previous failure');

    const fetcher = new StaticFetcher(() => ({ events: [], nextCursor: 'X' }));
    await pollAllTenantsForCalendar({ fetcher });

    expect(fetcher.fetchedFor.filter((id) => id === t.id)).toHaveLength(0);
  });

  it('uses an independent backoff state per channel: gmail-failure does not skip calendar', async () => {
    // gmail_inbound failures must not cascade to calendar polling — the
    // operator's calendar API can be healthy while their Gmail is rate
    // limited, and vice versa.
    const t = await createTestTenant('cal-indep');
    await giveTenantGoogleCreds(t.id);
    await recordPollingFailure(t.id, 'google', 'gmail_inbound', 'gmail boom');

    const fetcher = new StaticFetcher(() => ({
      events: [buildEvent('indep-1')],
      nextCursor: '2026-04-28T19:00:00.000Z',
    }));
    await pollAllTenantsForCalendar({ fetcher });

    expect(fetcher.fetchedFor).toContain(t.id);
  });

  it('captures per-tenant failures without breaking other tenants', async () => {
    const tFail = await createTestTenant('cal-fail');
    const tOk = await createTestTenant('cal-ok');
    await giveTenantGoogleCreds(tFail.id);
    await giveTenantGoogleCreds(tOk.id);

    const fetcher: CalendarFetcher = {
      vendor: 'google',
      fetch: async (args) => {
        if (args.tenantId === tFail.id) throw new Error('calendar down for this tenant');
        return {
          events: [buildEvent('ok-1')],
          nextCursor: '2026-04-28T19:30:00.000Z',
          hasMore: false,
        };
      },
    };
    const result = await pollAllTenantsForCalendar({ fetcher });

    const ourError = result.errors.find((e) => e.tenantId === tFail.id);
    expect(ourError).toBeDefined();
    expect(ourError?.error).toMatch(/calendar down/);

    const failState = await getPollingState(tFail.id, 'google', CALENDAR_CHANNEL);
    expect(failState?.consecutiveErrors).toBe(1);
    const okState = await getPollingState(tOk.id, 'google', CALENDAR_CHANNEL);
    expect(okState?.cursor).toBe('2026-04-28T19:30:00.000Z');
    expect(okState?.consecutiveErrors).toBe(0);
  });

  it('does not fetch for tenants without google credentials', async () => {
    const tWith = await createTestTenant('cal-with');
    const tWithout = await createTestTenant('cal-without');
    await giveTenantGoogleCreds(tWith.id);

    const fetcher = new StaticFetcher(() => ({ events: [], nextCursor: '0' }));
    await pollAllTenantsForCalendar({ fetcher });

    expect(fetcher.fetchedFor).toContain(tWith.id);
    expect(fetcher.fetchedFor).not.toContain(tWithout.id);
  });
});
