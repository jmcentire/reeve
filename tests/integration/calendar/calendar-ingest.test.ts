// End-to-end calendar ingestion test. A static fetcher controls exactly
// what events arrive; the rest of the pipeline (upsert, polling state)
// runs against real Postgres.

import { afterAll, describe, expect, it } from 'vitest';
import type {
  CalendarEvent,
  CalendarFetcher,
  FetchCalendarArgs,
  FetchCalendarResult,
} from '../../../src/adapters/calendar/inbound-interface.js';
import { ingestCalendar } from '../../../src/jobs/calendar-ingest.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { getExternalCalendarEventByExternalId } from '../../../src/persistence/external-calendar-events.js';
import { withTenant } from '../../../src/persistence/tenant-context.js';
import { getPollingState } from '../../../src/persistence/tenant-polling-state.js';
import { mustBeDefined } from '../../_helpers/assertions.js';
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

class StaticFetcher implements CalendarFetcher {
  readonly vendor = 'google';
  fetchCalls = 0;
  constructor(
    private readonly batches: readonly {
      events: readonly CalendarEvent[];
      nextCursor: string;
    }[],
  ) {}
  async fetch(_args: FetchCalendarArgs): Promise<FetchCalendarResult> {
    const batch = this.batches[Math.min(this.fetchCalls, this.batches.length - 1)];
    this.fetchCalls += 1;
    if (!batch) return { events: [], nextCursor: '0', hasMore: false };
    return { events: batch.events, nextCursor: batch.nextCursor, hasMore: false };
  }
}

function buildEvent(
  overrides: Partial<CalendarEvent> & Pick<CalendarEvent, 'externalId'>,
): CalendarEvent {
  return {
    externalCalendarId: 'primary',
    summary: 'Plumbing visit',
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
    ...overrides,
  };
}

describe('ingestCalendar', () => {
  it('inserts a new event and advances the polling cursor', async () => {
    const tenant = await createTestTenant();
    const fetcher = new StaticFetcher([
      { events: [buildEvent({ externalId: 'evt-1' })], nextCursor: '2026-04-28T18:00:00.000Z' },
    ]);

    const result = await ingestCalendar({ tenantId: tenant.id, fetcher });

    expect(result.fetched).toBe(1);
    expect(result.inserted).toBe(1);
    expect(result.updated).toBe(0);
    expect(result.nextCursor).toBe('2026-04-28T18:00:00.000Z');

    const stored = mustBeDefined(
      await getExternalCalendarEventByExternalId(tenant.id, 'google', 'primary', 'evt-1'),
    );
    expect(stored.summary).toBe('Plumbing visit');
    expect(stored.attendeeEmails).toEqual(['bob@customer.example']);

    const polling = mustBeDefined(await getPollingState(tenant.id, 'google', 'calendar'));
    expect(polling.cursor).toBe('2026-04-28T18:00:00.000Z');
    expect(polling.consecutiveErrors).toBe(0);
  });

  it('upserts an updated event in place (insert then update)', async () => {
    const tenant = await createTestTenant();
    const v1 = buildEvent({ externalId: 'evt-mut', summary: 'Plumbing visit' });
    const v2 = buildEvent({
      externalId: 'evt-mut',
      summary: 'Plumbing visit (rescheduled)',
      vendorUpdatedAt: new Date('2026-04-28T20:00:00Z'),
    });
    const fetcher = new StaticFetcher([
      { events: [v1], nextCursor: '2026-04-28T18:00:00.000Z' },
      { events: [v2], nextCursor: '2026-04-28T20:00:00.000Z' },
    ]);

    const r1 = await ingestCalendar({ tenantId: tenant.id, fetcher });
    const r2 = await ingestCalendar({ tenantId: tenant.id, fetcher });

    expect(r1.inserted).toBe(1);
    expect(r1.updated).toBe(0);
    expect(r2.inserted).toBe(0);
    expect(r2.updated).toBe(1);

    const stored = mustBeDefined(
      await getExternalCalendarEventByExternalId(tenant.id, 'google', 'primary', 'evt-mut'),
    );
    expect(stored.summary).toBe('Plumbing visit (rescheduled)');

    const polling = mustBeDefined(await getPollingState(tenant.id, 'google', 'calendar'));
    expect(polling.cursor).toBe('2026-04-28T20:00:00.000Z');
  });

  it('passes the previous cursor to the next fetch', async () => {
    const tenant = await createTestTenant();
    const fetcher = new (class extends StaticFetcher {
      lastCursor: string | null | undefined;
      override async fetch(args: FetchCalendarArgs): Promise<FetchCalendarResult> {
        this.lastCursor = args.cursor;
        return super.fetch(args);
      }
    })([
      { events: [], nextCursor: '2026-04-28T12:00:00.000Z' },
      { events: [], nextCursor: '2026-04-28T13:00:00.000Z' },
    ]);
    await ingestCalendar({ tenantId: tenant.id, fetcher });
    expect(fetcher.lastCursor).toBeFalsy();
    await ingestCalendar({ tenantId: tenant.id, fetcher });
    expect(fetcher.lastCursor).toBe('2026-04-28T12:00:00.000Z');
  });

  it('records polling failure and re-throws when the fetcher throws', async () => {
    const tenant = await createTestTenant();
    const fetcher: CalendarFetcher = {
      vendor: 'google',
      fetch: async () => {
        throw new Error('calendar boom');
      },
    };
    await expect(ingestCalendar({ tenantId: tenant.id, fetcher })).rejects.toThrow(/calendar boom/);
    const polling = mustBeDefined(await getPollingState(tenant.id, 'google', 'calendar'));
    expect(polling.consecutiveErrors).toBe(1);
    expect(polling.lastError).toMatch(/calendar boom/);
  });

  it('isolates ingestion across tenants', async () => {
    const tenantA = await createTestTenant('A');
    const tenantB = await createTestTenant('B');
    const fetcherA = new StaticFetcher([
      {
        events: [buildEvent({ externalId: 'shared-id', summary: 'A event' })],
        nextCursor: '2026-04-28T18:00:00.000Z',
      },
    ]);
    const fetcherB = new StaticFetcher([
      {
        events: [buildEvent({ externalId: 'shared-id', summary: 'B event' })],
        nextCursor: '2026-04-28T18:00:00.000Z',
      },
    ]);
    await ingestCalendar({ tenantId: tenantA.id, fetcher: fetcherA });
    await ingestCalendar({ tenantId: tenantB.id, fetcher: fetcherB });

    // Same external_id under different tenants → two distinct rows. RLS
    // makes each tenant only see its own.
    const aOwn = mustBeDefined(
      await getExternalCalendarEventByExternalId(tenantA.id, 'google', 'primary', 'shared-id'),
    );
    const bOwn = mustBeDefined(
      await getExternalCalendarEventByExternalId(tenantB.id, 'google', 'primary', 'shared-id'),
    );
    expect(aOwn.summary).toBe('A event');
    expect(bOwn.summary).toBe('B event');
    expect(aOwn.id).not.toBe(bOwn.id);

    // And tenant A cannot see tenant B's row through RLS.
    const aCount = await withTenant(tenantA.id, async (client) => {
      const r = await client.query<{ c: string }>(
        'SELECT count(*) AS c FROM external_calendar_events',
      );
      return Number.parseInt(r.rows[0]?.c ?? '0', 10);
    });
    expect(aCount).toBe(1);
  });
});
