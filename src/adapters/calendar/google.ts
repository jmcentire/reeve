// Google Calendar inbound fetcher. Polls the operator's primary calendar
// using `events.list` with `updatedMin`. Cursor is the latest vendor
// `updated` timestamp we've seen, encoded as RFC 3339.
//
// Choices for v0:
//   - primary calendar only. Multi-calendar arrives when an operator asks.
//   - showDeleted=true so cancellations land in the store as status=cancelled.
//   - singleEvents=true expands recurring events into instances. The
//     trade-off: a yearly recurring event becomes many rows. Acceptable
//     for v0 (small operators, modest calendars). Worth revisiting if a
//     future tenant has a heavily-recurring schedule.
//   - orderBy=updated keeps the cursor monotonic.

import type { SignetClient } from '../../signet/interface.js';
import { ensureFreshAccessToken } from '../../signet/token-refresh.js';
import type { OauthProvider } from '../oauth/interface.js';
import type {
  CalendarEvent,
  CalendarFetcher,
  FetchCalendarArgs,
  FetchCalendarResult,
} from './inbound-interface.js';

const GCAL_API = 'https://www.googleapis.com/calendar/v3';
const PRIMARY_CALENDAR_ID = 'primary';

export interface GoogleCalendarConfig {
  readonly signet: SignetClient;
  readonly googleOauthProvider: OauthProvider;
  readonly fetchImpl?: typeof fetch;
  // Override calendar id (tests / multi-calendar later).
  readonly calendarId?: string;
}

interface EventsListResponse {
  readonly items?: readonly GoogleEvent[];
  readonly nextPageToken?: string;
  readonly nextSyncToken?: string;
}

interface GoogleEventDateTime {
  readonly dateTime?: string; // RFC 3339 with timezone
  readonly date?: string; // 'YYYY-MM-DD' for all-day
  readonly timeZone?: string;
}

interface GoogleEventAttendee {
  readonly email?: string;
  readonly responseStatus?: string;
}

interface GoogleEvent {
  readonly id?: string;
  readonly status?: string; // 'confirmed' | 'tentative' | 'cancelled'
  readonly summary?: string;
  readonly description?: string;
  readonly location?: string;
  readonly start?: GoogleEventDateTime;
  readonly end?: GoogleEventDateTime;
  readonly organizer?: { email?: string };
  readonly attendees?: readonly GoogleEventAttendee[];
  readonly updated?: string; // RFC 3339
  readonly recurringEventId?: string;
}

export class GoogleCalendarFetcher implements CalendarFetcher {
  readonly vendor = 'google';
  private readonly fetchImpl: typeof fetch;
  private readonly calendarId: string;

  constructor(private readonly config: GoogleCalendarConfig) {
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.calendarId = config.calendarId ?? PRIMARY_CALENDAR_ID;
  }

  async fetch(args: FetchCalendarArgs): Promise<FetchCalendarResult> {
    const accessToken = await ensureFreshAccessToken({
      tenantId: args.tenantId,
      vendor: 'google',
      signet: this.config.signet,
      oauthProvider: this.config.googleOauthProvider,
    });

    const updatedMin =
      parseCursor(args.cursor) ?? args.bootstrapSince ?? new Date(Date.now() - 24 * 60 * 60 * 1000);
    const limit = args.limit ?? 250;

    const url = new URL(`${GCAL_API}/calendars/${encodeURIComponent(this.calendarId)}/events`);
    url.searchParams.set('updatedMin', updatedMin.toISOString());
    url.searchParams.set('showDeleted', 'true');
    url.searchParams.set('singleEvents', 'true');
    url.searchParams.set('orderBy', 'updated');
    url.searchParams.set('maxResults', String(Math.min(limit, 2500)));

    const res = await this.fetchImpl(url.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) {
      throw new Error(`google calendar events.list failed: ${res.status} ${await res.text()}`);
    }
    const data = (await res.json()) as EventsListResponse;
    const items = data.items ?? [];
    const events: CalendarEvent[] = [];
    for (const item of items) {
      const parsed = parseGoogleEvent(item, this.calendarId);
      if (parsed) events.push(parsed);
    }

    // Advance cursor to the newest vendor-updated timestamp we observed.
    // updatedMin is exclusive, so passing the newest update back will not
    // re-fetch the same event unless it's updated again.
    const newestUpdate = events.reduce<Date>((acc, e) => {
      if (!e.vendorUpdatedAt) return acc;
      return e.vendorUpdatedAt > acc ? e.vendorUpdatedAt : acc;
    }, updatedMin);

    return {
      events,
      nextCursor: cursorOf(newestUpdate),
      hasMore: Boolean(data.nextPageToken),
    };
  }
}

function parseGoogleEvent(ev: GoogleEvent, calendarId: string): CalendarEvent | null {
  if (!ev.id) return null;
  // Cancelled events that have never been confirmed (status='cancelled' on a
  // recurring instance we never saw) sometimes ship without start/end. Skip
  // those; we only want events we can place on the calendar.
  if (!ev.start || !ev.end) {
    if (ev.status === 'cancelled') {
      // Even cancelled events need start/end to be useful in the store.
      return null;
    }
    return null;
  }

  const startsAt = parseEventDateTime(ev.start);
  const endsAt = parseEventDateTime(ev.end);
  if (!startsAt || !endsAt) return null;

  const status = normalizeStatus(ev.status);
  const attendeeEmails = (ev.attendees ?? [])
    .map((a) => (a.email ?? '').trim().toLowerCase())
    .filter((e) => e.length > 0);
  const organizerEmail = ev.organizer?.email?.trim().toLowerCase() ?? null;
  const vendorUpdatedAt = ev.updated ? new Date(ev.updated) : null;

  return {
    externalId: ev.id,
    externalCalendarId: calendarId,
    summary: ev.summary ?? null,
    description: ev.description ?? null,
    location: ev.location ?? null,
    startsAt,
    endsAt,
    isAllDay: Boolean(ev.start.date && !ev.start.dateTime),
    organizerEmail,
    attendeeEmails,
    status,
    vendorUpdatedAt,
    raw: ev.recurringEventId ? { recurringEventId: ev.recurringEventId } : {},
  };
}

function parseEventDateTime(dt: GoogleEventDateTime): Date | null {
  if (dt.dateTime) {
    const d = new Date(dt.dateTime);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (dt.date) {
    // All-day. Interpret as local midnight in the event's tz when present;
    // fall back to UTC midnight if no timezone information is provided.
    //
    // Google encodes an all-day event as a bare `YYYY-MM-DD` with the
    // owning timezone alongside it. Parsing that date as `...T00:00:00Z`
    // pins it to UTC midnight, which for any non-UTC operator shifts the
    // event onto the wrong local calendar day (e.g. a UTC-5 operator sees
    // an all-day May 1 event render on April 30). Resolve the instant that
    // is local midnight in the event's timezone so it lands on the correct
    // day when displayed in that zone.
    const utcMidnight = new Date(`${dt.date}T00:00:00Z`);
    if (Number.isNaN(utcMidnight.getTime())) return null;
    if (!dt.timeZone) return utcMidnight;
    const offsetMs = timeZoneOffsetMs(utcMidnight, dt.timeZone);
    if (offsetMs === null) return utcMidnight;
    return new Date(utcMidnight.getTime() - offsetMs);
  }
  return null;
}

// Offset (in ms) of `timeZone` from UTC at the given instant, i.e.
// localWallClock - utc. Negative west of UTC (America/Chicago ≈ -5h in
// DST), positive east (Pacific/Kiritimati = +14h). Returns null when the
// timezone id is not recognized so the caller can fall back to UTC midnight
// rather than throw. Uses Intl instead of a tz library — Node ships the
// IANA database and all-day events never straddle a DST transition (US
// transitions fire at 02:00, not midnight), so the single-instant offset is
// exact here.
function timeZoneOffsetMs(instant: Date, timeZone: string): number | null {
  let parts: readonly Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(instant);
  } catch (err) {
    if (err instanceof RangeError) return null; // unknown timezone id
    throw err;
  }
  const field = (type: Intl.DateTimeFormatPartTypes): number => {
    const part = parts.find((p) => p.type === type);
    return part ? Number(part.value) : Number.NaN;
  };
  const localAsUtc = Date.UTC(
    field('year'),
    field('month') - 1,
    field('day'),
    field('hour'),
    field('minute'),
    field('second'),
  );
  if (Number.isNaN(localAsUtc)) return null;
  return localAsUtc - instant.getTime();
}

function normalizeStatus(s: string | undefined): CalendarEvent['status'] {
  if (s === 'tentative') return 'tentative';
  if (s === 'cancelled') return 'cancelled';
  return 'confirmed';
}

function parseCursor(cursor: string | null | undefined): Date | null {
  if (!cursor) return null;
  const d = new Date(cursor);
  return Number.isNaN(d.getTime()) ? null : d;
}

function cursorOf(d: Date): string {
  return d.toISOString();
}
