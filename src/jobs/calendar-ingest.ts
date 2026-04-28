// Calendar ingestion. Fetches events from a vendor calendar and upserts
// them into external_calendar_events. Tracks per-tenant cursor and error
// state via the shared tenant_polling_state table.
//
// Storage-layer-only for v0: events live as raw rows. The bookings
// projection (matching events to customers and resources) is a separate
// concern that lands in Sprint 4 part 1f.

import type { CalendarFetcher } from '../adapters/calendar/inbound-interface.js';
import type { TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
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
  }

  await recordPollingSuccess(tenantId, fetcher.vendor, CALENDAR_CHANNEL, result.nextCursor);

  logger.debug(
    { tenantId, vendor: fetcher.vendor, inserted, updated },
    'calendar ingest cycle complete',
  );

  return {
    fetched: result.events.length,
    inserted,
    updated,
    nextCursor: result.nextCursor,
    hasMore: result.hasMore,
  };
}
