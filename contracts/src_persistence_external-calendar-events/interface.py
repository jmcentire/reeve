# === External Calendar Events Persistence (src_persistence_external-calendar-events) v1 ===
#  Dependencies: ../domain/types, ./tenant-context
# Persistence layer for external calendar events from vendor calendars (currently Google). Provides upsert semantics on (tenant, vendor, calendar, external_id) to maintain faithful copies of events that update in place on re-polls. Handles tenant-scoped database operations for external calendar event storage and retrieval.

# Module invariants:
#   - All database operations are tenant-scoped via withTenant context
#   - Unique constraint on (tenant_id, external_vendor, external_calendar_id, external_id) enforces single copy per external event
#   - Database column names use snake_case; domain objects use camelCase
#   - Dates are stored as ISO strings in database, retrieved as Date objects
#   - attendee_emails stored as citext[] array in Postgres, cast to text[] on retrieval
#   - xmax='0' indicates INSERT; xmax≠'0' indicates UPDATE (Postgres internal, documented behavior)

class ExternalCalendarEvent:
    """Domain model representing an external calendar event with all metadata from vendor calendar"""
    id: string                               # required, Internal database identifier
    tenantId: TenantId                       # required, Tenant this event belongs to
    externalVendor: string                   # required, Calendar vendor identifier (e.g., 'google')
    externalCalendarId: string               # required, Vendor's calendar identifier
    externalId: string                       # required, Vendor's event identifier
    summary: string | null                   # required, Event title/summary
    description: string | null               # required, Event description/body
    location: string | null                  # required, Event location
    startsAt: Date                           # required, Event start time
    endsAt: Date                             # required, Event end time
    isAllDay: boolean                        # required, Whether event is all-day
    organizerEmail: string | null            # required, Email of event organizer
    attendeeEmails: readonly string[]        # required, Array of attendee email addresses
    status: EventStatus                      # required, Event confirmation status
    vendorUpdatedAt: Date | null             # required, Timestamp from vendor of last update

class EventStatus(Enum):
    """Event confirmation status enum"""
    confirmed = "confirmed"
    tentative = "tentative"
    cancelled = "cancelled"

class Row:
    """Database row representation with snake_case column names"""
    id: string                               # required
    tenant_id: string                        # required
    external_vendor: string                  # required
    external_calendar_id: string             # required
    external_id: string                      # required
    summary: string | null                   # required
    description: string | null               # required
    location: string | null                  # required
    starts_at: Date                          # required
    ends_at: Date                            # required
    is_all_day: boolean                      # required
    organizer_email: string | null           # required
    attendee_emails: string[]                # required
    status: EventStatus                      # required
    vendor_updated_at: Date | null           # required

class UpsertExternalCalendarEventArgs:
    """Arguments for upserting an external calendar event, excluding tenant_id which is passed separately"""
    externalVendor: string                   # required
    externalCalendarId: string               # required
    externalId: string                       # required
    summary: string | null                   # required
    description: string | null               # required
    location: string | null                  # required
    startsAt: Date                           # required
    endsAt: Date                             # required
    isAllDay: boolean                        # required
    organizerEmail: string | null            # required
    attendeeEmails: readonly string[]        # required
    status: EventStatus                      # required
    vendorUpdatedAt: Date | null             # required
    raw: Record<string, unknown>             # required, Raw vendor event data for debugging/auditing

class UpsertOutcome:
    """Result of an upsert operation indicating whether the event was inserted or updated"""
    event: ExternalCalendarEvent             # required, The resulting event after upsert
    action: UpsertAction                     # required, Whether the operation inserted or updated. Note: 'updated' is returned even if payload unchanged due to Postgres limitation

class UpsertAction(Enum):
    """Action taken during upsert operation"""
    inserted = "inserted"
    updated = "updated"

def rowToEvent(
    row: Row,
) -> ExternalCalendarEvent:
    """
    Transforms a database row (snake_case) into an ExternalCalendarEvent domain object (camelCase). Performs type coercion on tenant_id to TenantId type.

    Preconditions:
      - row must contain all required fields

    Postconditions:
      - Returns ExternalCalendarEvent with all fields mapped from row
      - tenant_id is cast to TenantId type
      - Field names converted from snake_case to camelCase

    Side effects: none
    Idempotent: yes
    """
    ...

async def upsertExternalCalendarEvent(
    tenantId: TenantId,
    args: UpsertExternalCalendarEventArgs,
) -> Promise<UpsertOutcome>:
    """
    Inserts or updates an external calendar event in the database. Uses ON CONFLICT to update existing events based on unique constraint (tenant_id, external_vendor, external_calendar_id, external_id). Detects insert vs update using Postgres xmax internal field.

    Preconditions:
      - tenantId must be valid
      - args.startsAt and args.endsAt must be valid Date objects
      - args.status must be one of 'confirmed', 'tentative', or 'cancelled'

    Postconditions:
      - Event is persisted to external_calendar_events table
      - If conflict on (tenant_id, external_vendor, external_calendar_id, external_id), existing row is updated
      - Returns the resulting event with action='inserted' if new, 'updated' if existing
      - Dates are converted to ISO string format for database storage
      - attendee_emails are cast to citext[] array in database

    Errors:
      - no_row_returned (Error): Database query returns no rows
          message: upsert external_calendar_events returned no row
      - database_error (DatabaseError): Database connection or query fails
      - tenant_context_error (Error): withTenant fails to establish tenant context

    Side effects: Writes to external_calendar_events table in Postgres database, May insert new row or update existing row based on conflict
    Idempotent: no
    """
    ...

async def getExternalCalendarEventByExternalId(
    tenantId: TenantId,
    externalVendor: string,
    externalCalendarId: string,
    externalId: string,
) -> Promise<ExternalCalendarEvent | null>:
    """
    Retrieves a single external calendar event by its external vendor identifiers (vendor, calendar ID, event ID). Returns null if not found. Query is tenant-scoped via withTenant context.

    Preconditions:
      - tenantId must be valid

    Postconditions:
      - Returns ExternalCalendarEvent if matching event found
      - Returns null if no event matches the criteria
      - Query respects tenant isolation via withTenant context

    Errors:
      - database_error (DatabaseError): Database connection or query fails
      - tenant_context_error (Error): withTenant fails to establish tenant context

    Side effects: Reads from external_calendar_events table
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['ExternalCalendarEvent', 'EventStatus', 'Row', 'UpsertExternalCalendarEventArgs', 'UpsertOutcome', 'UpsertAction', 'rowToEvent', 'upsertExternalCalendarEvent', 'Error', 'DatabaseError', 'getExternalCalendarEventByExternalId']
