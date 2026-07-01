// Google Calendar fetcher tests. Uses fetchImpl injection so no real HTTP
// calls; persistence + token refresh exercised against real Postgres + the
// stub Signet vault.

import { afterAll, describe, expect, it } from 'vitest';
import { GoogleCalendarFetcher } from '../../../src/adapters/calendar/google.js';
import type { OauthProvider, TokenSet } from '../../../src/adapters/oauth/interface.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { getSignet } from '../../../src/signet/stub.js';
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

const stubProvider: OauthProvider = {
  vendor: 'google',
  buildAuthUrl: () => '',
  exchangeCodeForTokens: async () => {
    throw new Error('not used');
  },
  refreshAccessToken: async (): Promise<TokenSet> => ({
    accessToken: 'refreshed',
    refreshToken: null,
    expiresAt: new Date(Date.now() + 3600 * 1000),
    scope: '',
    tokenType: 'Bearer',
    idToken: null,
    extra: {},
  }),
};

interface FakeEvent {
  id: string;
  status?: 'confirmed' | 'tentative' | 'cancelled';
  summary?: string;
  description?: string;
  location?: string;
  start: { dateTime?: string; date?: string; timeZone?: string };
  end: { dateTime?: string; date?: string; timeZone?: string };
  organizer?: { email?: string };
  attendees?: { email: string }[];
  updated?: string;
  recurringEventId?: string;
}

// Render an instant as its YYYY-MM-DD calendar day in a given IANA zone,
// built from Intl parts so the assertion doesn't depend on locale format.
function localCalendarDay(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function eventsListResponse(events: FakeEvent[], nextPageToken?: string): Response {
  return new Response(
    JSON.stringify({ items: events, ...(nextPageToken ? { nextPageToken } : {}) }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

async function setupTenantWithToken() {
  const tenant = await createTestTenant();
  const signet = getSignet();
  await signet.put({
    tenantId: tenant.id,
    vendor: 'google',
    credentialKey: 'oauth_access_token',
    value: 'fake.access.token',
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });
  return { tenant, signet };
}

describe('GoogleCalendarFetcher.fetch', () => {
  it('parses a basic event with attendees', async () => {
    const { tenant } = await setupTenantWithToken();
    const event: FakeEvent = {
      id: 'evt-1',
      status: 'confirmed',
      summary: 'Plumbing visit — 123 Main',
      description: 'fix leaking sink',
      location: '123 Main St',
      start: { dateTime: '2026-04-30T14:00:00-05:00' },
      end: { dateTime: '2026-04-30T15:00:00-05:00' },
      organizer: { email: 'operator@example.com' },
      attendees: [{ email: 'Bob@Customer.Example' }, { email: 'operator@example.com' }],
      updated: '2026-04-28T18:30:00.000Z',
    };
    const fakeFetch: typeof fetch = async () => eventsListResponse([event]);
    const fetcher = new GoogleCalendarFetcher({
      signet: getSignet(),
      googleOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    // Pin bootstrapSince well before the event's vendor-updated timestamp
    // so the cursor advances to the event's update time deterministically.
    // Without this, production code falls back to Date.now() - 24h, and as
    // wall-clock time passes the fallback floor, the cursor stops landing
    // on the event's update time. Bug is in the test, not production.
    const result = await fetcher.fetch({
      tenantId: tenant.id,
      bootstrapSince: new Date('2026-01-01T00:00:00Z'),
    });
    expect(result.events).toHaveLength(1);
    const first = mustBeDefined(result.events[0]);
    expect(first.externalId).toBe('evt-1');
    expect(first.externalCalendarId).toBe('primary');
    expect(first.summary).toBe('Plumbing visit — 123 Main');
    expect(first.organizerEmail).toBe('operator@example.com');
    expect(first.attendeeEmails).toEqual(['bob@customer.example', 'operator@example.com']);
    expect(first.status).toBe('confirmed');
    expect(first.isAllDay).toBe(false);
    // The cursor advances to the newest vendor-updated value seen.
    expect(result.nextCursor).toBe('2026-04-28T18:30:00.000Z');
  });

  it('parses an all-day event', async () => {
    const { tenant } = await setupTenantWithToken();
    const event: FakeEvent = {
      id: 'evt-allday',
      summary: 'Vacation',
      start: { date: '2026-05-01' },
      end: { date: '2026-05-02' },
      updated: '2026-04-28T10:00:00.000Z',
    };
    const fakeFetch: typeof fetch = async () => eventsListResponse([event]);
    const fetcher = new GoogleCalendarFetcher({
      signet: getSignet(),
      googleOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    const result = await fetcher.fetch({ tenantId: tenant.id });
    const first = mustBeDefined(result.events[0]);
    expect(first.isAllDay).toBe(true);
    expect(first.startsAt.toISOString()).toBe('2026-05-01T00:00:00.000Z');
    expect(first.endsAt.toISOString()).toBe('2026-05-02T00:00:00.000Z');
  });

  it('resolves an all-day event to local midnight in the event timezone', async () => {
    const { tenant } = await setupTenantWithToken();
    // All-day May 1 in America/Chicago (UTC-5 under May DST). Naive
    // UTC-midnight parsing pins the instant to 2026-05-01T00:00Z, which
    // renders as April 30 for a Chicago operator — the day-shift bug. The
    // fixed parser resolves the instant that is local midnight in the
    // event's zone (05:00Z), preserving the calendar day on display.
    const event: FakeEvent = {
      id: 'evt-allday-tz',
      summary: 'Vacation',
      start: { date: '2026-05-01', timeZone: 'America/Chicago' },
      end: { date: '2026-05-02', timeZone: 'America/Chicago' },
      updated: '2026-04-28T10:00:00.000Z',
    };
    const fakeFetch: typeof fetch = async () => eventsListResponse([event]);
    const fetcher = new GoogleCalendarFetcher({
      signet: getSignet(),
      googleOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    const result = await fetcher.fetch({ tenantId: tenant.id });
    const first = mustBeDefined(result.events[0]);
    expect(first.isAllDay).toBe(true);
    // Local midnight in Chicago (CDT, UTC-5) is 05:00 UTC.
    expect(first.startsAt.toISOString()).toBe('2026-05-01T05:00:00.000Z');
    expect(first.endsAt.toISOString()).toBe('2026-05-02T05:00:00.000Z');
    // The stored instant renders on the correct local calendar day...
    expect(localCalendarDay(first.startsAt, 'America/Chicago')).toBe('2026-05-01');
    // ...whereas the old UTC-midnight instant would have shifted it back.
    const buggyInstant = new Date('2026-05-01T00:00:00Z');
    expect(localCalendarDay(buggyInstant, 'America/Chicago')).toBe('2026-04-30');
  });

  it('parses cancelled events with a cancelled status', async () => {
    const { tenant } = await setupTenantWithToken();
    const event: FakeEvent = {
      id: 'evt-cancelled',
      status: 'cancelled',
      summary: 'Cancelled appointment',
      start: { dateTime: '2026-05-01T09:00:00Z' },
      end: { dateTime: '2026-05-01T10:00:00Z' },
      updated: '2026-04-28T11:00:00.000Z',
    };
    const fakeFetch: typeof fetch = async () => eventsListResponse([event]);
    const fetcher = new GoogleCalendarFetcher({
      signet: getSignet(),
      googleOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    const result = await fetcher.fetch({ tenantId: tenant.id });
    const first = mustBeDefined(result.events[0]);
    expect(first.status).toBe('cancelled');
  });

  it('skips events without start/end (e.g. cancelled stub on never-confirmed instances)', async () => {
    const { tenant } = await setupTenantWithToken();
    const event: FakeEvent = {
      id: 'evt-nostart',
      status: 'cancelled',
      start: {},
      end: {},
    };
    const fakeFetch: typeof fetch = async () => eventsListResponse([event]);
    const fetcher = new GoogleCalendarFetcher({
      signet: getSignet(),
      googleOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    const result = await fetcher.fetch({ tenantId: tenant.id });
    expect(result.events).toHaveLength(0);
  });

  it('preserves the cursor when no events are returned', async () => {
    const { tenant } = await setupTenantWithToken();
    const fakeFetch: typeof fetch = async () => eventsListResponse([]);
    const fetcher = new GoogleCalendarFetcher({
      signet: getSignet(),
      googleOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    const cursor = '2026-04-28T12:00:00.000Z';
    const result = await fetcher.fetch({ tenantId: tenant.id, cursor });
    expect(result.events).toHaveLength(0);
    expect(result.nextCursor).toBe(cursor);
  });

  it('passes updatedMin and the standard query params', async () => {
    const { tenant } = await setupTenantWithToken();
    let capturedUrl: string | undefined;
    const fakeFetch: typeof fetch = async (input) => {
      capturedUrl = typeof input === 'string' ? input : (input as URL).toString();
      return eventsListResponse([]);
    };
    const fetcher = new GoogleCalendarFetcher({
      signet: getSignet(),
      googleOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    await fetcher.fetch({
      tenantId: tenant.id,
      cursor: '2026-04-28T12:00:00.000Z',
    });
    const url = new URL(mustBeDefined(capturedUrl));
    expect(url.searchParams.get('updatedMin')).toBe('2026-04-28T12:00:00.000Z');
    expect(url.searchParams.get('showDeleted')).toBe('true');
    expect(url.searchParams.get('singleEvents')).toBe('true');
    expect(url.searchParams.get('orderBy')).toBe('updated');
  });

  it('issues a Bearer token from the vault', async () => {
    const { tenant } = await setupTenantWithToken();
    let captured: string | undefined;
    const fakeFetch: typeof fetch = async (_input, init) => {
      captured = new Headers(init?.headers as HeadersInit).get('Authorization') ?? undefined;
      return eventsListResponse([]);
    };
    const fetcher = new GoogleCalendarFetcher({
      signet: getSignet(),
      googleOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    await fetcher.fetch({ tenantId: tenant.id });
    expect(captured).toBe('Bearer fake.access.token');
  });

  it('throws on non-OK responses', async () => {
    const { tenant } = await setupTenantWithToken();
    const fakeFetch: typeof fetch = async () =>
      new Response('boom', { status: 500, statusText: 'Server Error' });
    const fetcher = new GoogleCalendarFetcher({
      signet: getSignet(),
      googleOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    await expect(fetcher.fetch({ tenantId: tenant.id })).rejects.toThrow(/events.list failed/);
  });

  it('reports hasMore=true when nextPageToken is present', async () => {
    const { tenant } = await setupTenantWithToken();
    const event: FakeEvent = {
      id: 'evt-page',
      summary: 'Some event',
      start: { dateTime: '2026-05-01T09:00:00Z' },
      end: { dateTime: '2026-05-01T10:00:00Z' },
      updated: '2026-04-28T13:00:00.000Z',
    };
    const fakeFetch: typeof fetch = async () => eventsListResponse([event], 'page-2');
    const fetcher = new GoogleCalendarFetcher({
      signet: getSignet(),
      googleOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    const result = await fetcher.fetch({ tenantId: tenant.id });
    expect(result.hasMore).toBe(true);
  });
});
