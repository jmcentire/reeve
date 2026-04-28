// Calendar ingestion. Fetches events from a vendor calendar, upserts
// them into external_calendar_events, and links recognizable attendees
// to customers (cross-channel dedup: same email arriving via Gmail or
// as a calendar attendee resolves to the same customer row).
//
// What this does NOT do: project events into the bookings table. That
// requires customer + resource matching with operator review on
// ambiguity, which is downstream work.

import type { CalendarEvent, CalendarFetcher } from '../adapters/calendar/inbound-interface.js';
import type { TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import { findOrCreateCustomerByEmail } from '../persistence/customer-emails.js';
import { linkCustomerToCalendarEvent } from '../persistence/external-calendar-event-customers.js';
import { upsertExternalCalendarEvent } from '../persistence/external-calendar-events.js';
import {
  getPollingState,
  recordPollingFailure,
  recordPollingSuccess,
} from '../persistence/tenant-polling-state.js';

export interface IngestCalendarResult {
  readonly fetched: number;
  readonly inserted: number;
  readonly updated: number;
  readonly customersLinked: number;
  readonly customersCreated: number;
  readonly nextCursor: string;
  readonly hasMore: boolean;
}

export interface IngestCalendarArgs {
  readonly tenantId: TenantId;
  readonly fetcher: CalendarFetcher;
  readonly limit?: number;
}

export const CALENDAR_CHANNEL = 'calendar';

export async function ingestCalendar(args: IngestCalendarArgs): Promise<IngestCalendarResult> {
  const { tenantId, fetcher } = args;
  const previousState = await getPollingState(tenantId, fetcher.vendor, CALENDAR_CHANNEL);

  let result: Awaited<ReturnType<typeof fetcher.fetch>>;
  try {
    result = await fetcher.fetch({
      tenantId,
      cursor: previousState?.cursor ?? null,
      ...(args.limit !== undefined ? { limit: args.limit } : {}),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await recordPollingFailure(tenantId, fetcher.vendor, CALENDAR_CHANNEL, msg);
    throw err;
  }

  let inserted = 0;
  let updated = 0;
  let customersLinked = 0;
  let customersCreated = 0;
  for (const event of result.events) {
    const outcome = await upsertExternalCalendarEvent(tenantId, {
      externalVendor: fetcher.vendor,
      externalCalendarId: event.externalCalendarId,
      externalId: event.externalId,
      summary: event.summary,
      description: event.description,
      location: event.location,
      startsAt: event.startsAt,
      endsAt: event.endsAt,
      isAllDay: event.isAllDay,
      organizerEmail: event.organizerEmail,
      attendeeEmails: event.attendeeEmails,
      status: event.status,
      vendorUpdatedAt: event.vendorUpdatedAt,
      raw: event.raw,
    });
    if (outcome.action === 'inserted') inserted += 1;
    else updated += 1;

    const linkOutcome = await linkAttendeesToCustomers(tenantId, outcome.event.id, event);
    customersLinked += linkOutcome.linked;
    customersCreated += linkOutcome.created;
  }

  await recordPollingSuccess(tenantId, fetcher.vendor, CALENDAR_CHANNEL, result.nextCursor);

  logger.debug(
    { tenantId, vendor: fetcher.vendor, inserted, updated, customersLinked, customersCreated },
    'calendar ingest cycle complete',
  );

  return {
    fetched: result.events.length,
    inserted,
    updated,
    customersLinked,
    customersCreated,
    nextCursor: result.nextCursor,
    hasMore: result.hasMore,
  };
}

interface LinkOutcome {
  readonly linked: number;
  readonly created: number;
}

// For each non-organizer attendee, find or create a customer by email
// and link them to the event. The organizer is presumed to be the
// operator themselves (it's their calendar) — making them a customer
// would be a confusing self-link.
async function linkAttendeesToCustomers(
  tenantId: TenantId,
  eventDbId: string,
  event: CalendarEvent,
): Promise<LinkOutcome> {
  let linked = 0;
  let created = 0;
  const organizer = event.organizerEmail?.toLowerCase() ?? null;
  for (const rawEmail of event.attendeeEmails) {
    const email = rawEmail.toLowerCase();
    if (organizer && email === organizer) continue;
    const result = await findOrCreateCustomerByEmail(tenantId, email);
    if (result.created) created += 1;
    await linkCustomerToCalendarEvent(tenantId, eventDbId, result.customerId);
    linked += 1;
  }
  return { linked, created };
}
