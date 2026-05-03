# === Calendar Ingest Job (src_jobs_calendar-ingest) v1 ===
#  Dependencies: ../adapters/calendar/inbound-interface, ../domain/types, ../observability/logger, ../persistence/customer-emails, ../persistence/external-calendar-event-customers, ../persistence/external-calendar-events, ../persistence/tenant-polling-state
# Fetches events from vendor calendars, upserts them into external_calendar_events, and links attendees to customers via email deduplication. Does NOT project events into bookings table (downstream work).

# Module invariants:
#   - CALENDAR_CHANNEL constant is 'calendar' and used for all polling state operations
#   - Organizer email is never linked as a customer (assumed to be the operator)
#   - Email normalization is case-insensitive (toLowerCase() applied)
#   - Polling state is updated atomically: success with cursor, or failure with error message

class IngestCalendarResult:
    """Result object returned from calendar ingestion cycle"""
    fetched: number                          # required, Number of events fetched from vendor
    inserted: number                         # required, Number of new events inserted
    updated: number                          # required, Number of existing events updated
    customersLinked: number                  # required, Total customer-event links created
    customersCreated: number                 # required, Number of new customers created from attendee emails
    nextCursor: string                       # required, Pagination cursor for next fetch
    hasMore: boolean                         # required, Whether more events are available to fetch

class IngestCalendarArgs:
    """Arguments for calendar ingestion function"""
    tenantId: TenantId                       # required, Tenant identifier for multi-tenant isolation
    fetcher: CalendarFetcher                 # required, Calendar adapter implementing vendor-specific fetch logic
    limit: number = None                     # optional, Optional limit on number of events to fetch per cycle

class LinkOutcome:
    """Internal result tracking customer linking for a single event"""
    linked: number                           # required, Number of customers linked to event
    created: number                          # required, Number of new customers created during linking

async def ingestCalendar(
    args: IngestCalendarArgs,
) -> Promise<IngestCalendarResult>:
    """
    Main ingestion flow: fetches calendar events from vendor, upserts into database, links attendees to customers, and records polling state

    Preconditions:
      - args.tenantId must be a valid tenant identifier
      - args.fetcher must implement CalendarFetcher interface with .fetch() and .vendor property

    Postconditions:
      - All fetched events are upserted into external_calendar_events table
      - All non-organizer attendees are linked to customer records (created if necessary)
      - Polling state is updated with nextCursor on success
      - Polling failure is recorded if fetcher.fetch() throws
      - Returns statistics: fetched, inserted, updated, customersLinked, customersCreated, nextCursor, hasMore

    Errors:
      - FetcherError (Error): fetcher.fetch() throws (network failure, auth error, rate limit, etc.)
          behavior: Records polling failure with error message, then re-throws original exception
      - DatabaseError (Error): Any persistence operation fails (upsertExternalCalendarEvent, findOrCreateCustomerByEmail, linkCustomerToCalendarEvent, recordPollingSuccess)
          behavior: Exception propagates; polling state may be inconsistent (partial success not rolled back)

    Side effects: Reads polling state from tenant_polling_state table, Writes/updates records in external_calendar_events table, Writes records to external_calendar_event_customers link table, Creates customer records via findOrCreateCustomerByEmail, Updates tenant_polling_state with success or failure, Logs debug message on completion
    Idempotent: no
    """
    ...

async def linkAttendeesToCustomers(
    tenantId: TenantId,
    eventDbId: string,
    event: CalendarEvent,
) -> Promise<LinkOutcome>:
    """
    Internal helper: for each non-organizer attendee email, finds or creates customer record and links to event. Skips organizer to avoid self-link.

    Preconditions:
      - eventDbId must be a valid database identifier for an existing external_calendar_events record
      - event.attendeeEmails must be an array (may be empty)

    Postconditions:
      - All attendee emails (excluding organizer) are normalized to lowercase
      - Each non-organizer attendee has a customer record (created if not exists)
      - Each non-organizer attendee is linked to eventDbId in external_calendar_event_customers
      - Returns count of customers linked and count of new customers created

    Errors:
      - DatabaseError (Error): findOrCreateCustomerByEmail or linkCustomerToCalendarEvent fails
          behavior: Exception propagates; partial links may exist (not transactional across attendees)

    Side effects: Creates customer records for unknown attendee emails, Writes link records to external_calendar_event_customers table
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['IngestCalendarResult', 'IngestCalendarArgs', 'LinkOutcome', 'ingestCalendar', 'Error', 'linkAttendeesToCustomers']
