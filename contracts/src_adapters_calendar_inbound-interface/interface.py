# === Calendar Inbound Interface (src_adapters_calendar_inbound-interface) v1 ===
#  Dependencies: ../../domain/types.js
# Tenant-scoped inbound calendar interface for reading calendar events from external vendors (Google Calendar, etc.) using credentials from the Signet vault. Implements a cursor-based pagination model where cursors are opaque to callers and track vendor-specific 'updated since' semantics.

# Module invariants:
#   - Cursors are opaque to callers and must not be parsed or modified
#   - Cursor format is vendor-specific and encodes 'updated since' semantics
#   - Cursors must be round-tripped unchanged on the next poll
#   - All email addresses in attendeeEmails are bare emails (citext-comparable)
#   - startsAt must be before or equal to endsAt for valid events
#   - raw field contains only JSON-safe subset of vendor data

class CalendarEvent:
    """A calendar event fetched from an external calendar vendor"""
    externalId: string                       # required, vendor's event id
    externalCalendarId: string               # required, 'primary' or vendor-specific calendar id
    summary: string | null                   # required, Event summary/title
    description: string | null               # required, Event description/notes
    location: string | null                  # required, Event location
    startsAt: Date                           # required, Event start timestamp
    endsAt: Date                             # required, Event end timestamp
    isAllDay: boolean                        # required, Whether this is an all-day event
    organizerEmail: string | null            # required, Email of the event organizer
    attendeeEmails: readonly string[]        # required, bare emails (citext-comparable)
    status: EventStatus                      # required, Event confirmation status
    vendorUpdatedAt: Date | null             # required, The vendor's update timestamp. Used to advance the cursor; also useful for newest-wins conflict resolution if we ever upsert from multiple sources.
    raw: Record<string, unknown>             # required, Vendor-specific payload for round-tripping (recurrence rules, hangout link, etc.). Trimmed to a JSON-safe subset.

class EventStatus(Enum):
    """Calendar event status"""
    confirmed = "confirmed"
    tentative = "tentative"
    cancelled = "cancelled"

class FetchCalendarArgs:
    """Arguments for fetching calendar events with cursor-based pagination"""
    tenantId: TenantId                       # required, Tenant identifier for credential lookup
    cursor: string | null = None             # optional, Opaque cursor from the previous fetch. null/undefined on first call.
    bootstrapSince: Date = None              # optional, Backstop for first-time polls: don't ingest events updated before this.
    limit: number = None                     # optional, Soft cap on number of events returned in one fetch.

class FetchCalendarResult:
    """Result of fetching calendar events with pagination metadata"""
    events: readonly CalendarEvent[]         # required, List of calendar events returned in this fetch
    nextCursor: string                       # required, Opaque cursor to pass on the next fetch.
    hasMore: boolean                         # required, True if there are more events beyond the limit.

class CalendarFetcher:
    """Interface for vendor-specific calendar fetcher implementations"""
    vendor: string                           # required, Vendor identifier (e.g., 'google', 'microsoft')

TenantId = primitive  # Tenant identifier type imported from domain types

async def fetch(
    args: FetchCalendarArgs,
) -> Promise<FetchCalendarResult>:
    """
    Fetches calendar events for a tenant using vendor-specific API and credentials from Signet vault. Implements cursor-based pagination with vendor 'updated since' semantics. Returns events with pagination metadata.

    Preconditions:
      - args.tenantId must be valid
      - If args.cursor is provided, it must be a valid opaque cursor from a previous fetch
      - If args.limit is provided, it should be a positive integer
      - Credentials for the tenant must exist in the Signet vault

    Postconditions:
      - Returns a FetchCalendarResult with events, nextCursor, and hasMore flag
      - nextCursor can be used for the next fetch to continue pagination
      - If args.bootstrapSince is provided, only events updated after that timestamp are included
      - If args.limit is provided, returns at most that many events
      - hasMore is true if more events exist beyond the returned set

    Errors:
      - AuthenticationError (Error): Tenant credentials not found in Signet vault or are invalid
      - NetworkError (Error): Network failure when calling vendor API
      - VendorAPIError (Error): Vendor API returns an error response (rate limit, quota exceeded, etc.)
      - InvalidCursorError (Error): Provided cursor is malformed or expired

    Side effects: Reads credentials from Signet vault, Makes network calls to external calendar vendor API
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['CalendarEvent', 'EventStatus', 'FetchCalendarArgs', 'FetchCalendarResult', 'CalendarFetcher', 'fetch', 'Error']
