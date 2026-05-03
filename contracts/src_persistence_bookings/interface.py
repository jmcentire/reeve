# === Bookings Persistence (src_persistence_bookings) v1 ===
#  Dependencies: ../domain/types, ./tenant-context
# Persistence layer for scheduled service appointments (bookings). Manages CRUD operations on bookings with multi-tenant isolation via withTenant. Enforces time-slot exclusion at the database level via PostgreSQL EXCLUDE USING gist constraint on scheduled_range. Provides read operations for the Scheduler agent (listScheduledBookingsForResource, listScheduledBookingsInWindow) and mutators for operator-approved actions (createBooking, rescheduleBooking, cancelBooking).

# Module invariants:
#   - BOOKING_COLUMNS constant defines projection query for bookings table
#   - Time slots represented as PostgreSQL tstzrange with '[)' half-open intervals
#   - Database EXCLUDE USING gist constraint enforces non-overlapping scheduled bookings per (tenant, resource)
#   - Empty supplies arrays stored as NULL in database, returned as empty array [] in domain
#   - Only status='scheduled' bookings can be rescheduled or cancelled
#   - Cancelled bookings excluded from EXCLUDE constraint via WHERE clause
#   - listScheduledBookingsInWindow hard-capped at 200 results
#   - Tenant isolation enforced via withTenant wrapper on all database operations

class Booking:
    """Domain model for a service appointment booking"""
    id: string                               # required, Unique booking identifier
    tenantId: TenantId                       # required, Tenant identifier for multi-tenant isolation
    customerId: CustomerId                   # required, Customer identifier for the booking
    resourceId: string                       # required, Resource (e.g., plumber, technician) assigned to the booking
    scheduledFrom: Date                      # required, Start timestamp of the scheduled appointment
    scheduledUntil: Date                     # required, End timestamp of the scheduled appointment
    status: BookingStatus                    # required, Current status of the booking
    supplies: readonly string[]              # required, List of supplies needed for the appointment
    notes: string | null                     # required, Optional notes about the booking, includes cancellation reasons

class BookingStatus(Enum):
    """Status enum for booking lifecycle"""
    scheduled = "scheduled"
    completed = "completed"
    cancelled = "cancelled"
    no_show = "no_show"

class BookingRow:
    """Internal database row representation with snake_case columns"""
    id: string                               # required
    tenant_id: string                        # required
    customer_id: string                      # required
    resource_id: string                      # required
    scheduled_lower: Date                    # required, Lower bound of scheduled_range extracted via lower()
    scheduled_upper: Date                    # required, Upper bound of scheduled_range extracted via upper()
    status: BookingStatus                    # required
    supplies: string[] | null                # required
    notes: string | null                     # required

class CreateBookingArgs:
    """Arguments for creating a new booking"""
    customerId: CustomerId                   # required
    resourceId: string                       # required
    scheduledFrom: Date                      # required
    scheduledUntil: Date                     # required
    supplies: readonly string[] = None       # optional, Optional supplies list, defaults to empty/null if not provided
    notes: string | null = None              # optional, Optional notes

class RescheduleBookingArgs:
    """Arguments for rescheduling an existing booking"""
    newScheduledFrom: Date                   # required
    newScheduledUntil: Date                  # required
    notes: string | null = None              # optional, Optional notes to append or update

TenantId = primitive  # Tenant identifier type from domain

CustomerId = primitive  # Customer identifier type from domain

def rowToBooking(
    row: BookingRow,
) -> Booking:
    """
    Transforms a database BookingRow into the domain Booking model. Converts snake_case DB columns to camelCase domain fields, handles null supplies by defaulting to empty array.

    Postconditions:
      - Returns Booking with supplies as empty array if row.supplies is null
      - Preserves all fields from row with appropriate type casting

    Side effects: none
    Idempotent: yes
    """
    ...

async def createBooking(
    tenantId: TenantId,
    args: CreateBookingArgs,
) -> Promise<Booking>:
    """
    Inserts a new booking into the database with status 'scheduled'. Uses PostgreSQL tstzrange for time slot representation. Empty supplies array is stored as null. The database EXCLUDE constraint enforces time-slot exclusion; violations surface as PostgreSQL errors.

    Postconditions:
      - Returns newly created Booking with generated id
      - Booking stored with tstzrange('[)') half-open interval
      - Empty supplies array converted to null in database
      - Status implicitly set to 'scheduled' by database default

    Errors:
      - insert_returned_no_row (Error): Database INSERT returns no row (unexpected DB state)
          message: insert booking returned no row
      - exclude_constraint_violation (PostgreSQL Error): Time slot overlaps with existing booking on same (tenant, resource)
          constraint: EXCLUDE USING gist on scheduled_range
      - tenant_isolation_error (Error): withTenant fails (tenant context issues)

    Side effects: Inserts row into bookings table, May trigger database EXCLUDE constraint violation if time slot overlaps
    Idempotent: no
    """
    ...

async def getBookingById(
    tenantId: TenantId,
    bookingId: string,
) -> Promise<Booking | null>:
    """
    Retrieves a single booking by its id within the tenant context. Returns null if not found. Tenant isolation enforced by withTenant.

    Postconditions:
      - Returns Booking if found and belongs to tenant
      - Returns null if booking not found or belongs to different tenant

    Errors:
      - tenant_isolation_error (Error): withTenant fails (tenant context issues)

    Side effects: none
    Idempotent: yes
    """
    ...

async def listScheduledBookingsForResource(
    tenantId: TenantId,
    resourceId: string,
    windowFrom: Date,
    windowUntil: Date,
) -> Promise<readonly Booking[]>:
    """
    Returns all bookings with status='scheduled' for a specific resource that overlap the given time window. Excludes cancelled, completed, and no_show bookings. Results ordered by scheduled_lower ASC. Used by Scheduler agent's get_day_schedule tool.

    Postconditions:
      - Returns only bookings with status='scheduled'
      - Returns only bookings for the specified resourceId
      - Returns only bookings overlapping [windowFrom, windowUntil)
      - Results sorted by scheduledFrom ascending
      - Excludes cancelled, completed, no_show bookings

    Errors:
      - tenant_isolation_error (Error): withTenant fails (tenant context issues)

    Side effects: none
    Idempotent: yes
    """
    ...

async def listScheduledBookingsInWindow(
    tenantId: TenantId,
    windowFrom: Date,
    windowUntil: Date,
) -> Promise<readonly Booking[]>:
    """
    Returns all bookings with status='scheduled' across all resources within the time window. Capped at 200 results. Used by Scheduler agent for cross-resource reasoning (e.g., reassigning customers to different resources). Results ordered by scheduled_lower ASC.

    Postconditions:
      - Returns only bookings with status='scheduled'
      - Returns bookings across all resources within tenant
      - Returns only bookings overlapping [windowFrom, windowUntil)
      - Results sorted by scheduledFrom ascending
      - Maximum 200 results returned (hard limit)

    Errors:
      - tenant_isolation_error (Error): withTenant fails (tenant context issues)

    Side effects: none
    Idempotent: yes
    """
    ...

async def rescheduleBooking(
    tenantId: TenantId,
    bookingId: string,
    args: RescheduleBookingArgs,
) -> Promise<Booking>:
    """
    Updates the scheduled_range of a booking that is currently in 'scheduled' status. The database EXCLUDE constraint ensures the new range does not overlap other scheduled bookings on the same (tenant, resource). Notes parameter uses COALESCE to preserve existing notes if not provided. Idempotent for same range values.

    Preconditions:
      - Booking must exist
      - Booking must have status='scheduled'

    Postconditions:
      - Booking scheduled_range updated to new time slot
      - Notes updated if provided, otherwise preserved
      - Status remains 'scheduled'

    Errors:
      - booking_not_found_or_not_scheduled (Error): Booking not found or status is not 'scheduled'
          message: rescheduleBooking: booking {bookingId} not found or not in 'scheduled' status
      - exclude_constraint_violation (PostgreSQL Error): New time slot overlaps with existing booking on same (tenant, resource)
          constraint: EXCLUDE USING gist on scheduled_range
      - tenant_isolation_error (Error): withTenant fails (tenant context issues)

    Side effects: Updates bookings table row, May trigger database EXCLUDE constraint violation if new time slot overlaps
    Idempotent: yes
    """
    ...

async def cancelBooking(
    tenantId: TenantId,
    bookingId: string,
    reason: string,
) -> Promise<Booking>:
    """
    Marks a booking as cancelled by setting status='cancelled' and appending cancellation reason to notes. Only bookings with status='scheduled' can be cancelled. Cancelled bookings are excluded from the EXCLUDE constraint, freeing the time slot for re-booking. Reason is formatted as 'cancelled: {reason}' and appended to existing notes with newline separator.

    Preconditions:
      - Booking must exist
      - Booking must have status='scheduled'

    Postconditions:
      - Booking status changed to 'cancelled'
      - Notes updated with 'cancelled: {reason}' appended (with newline if existing notes present)
      - Time slot freed for re-booking (excluded from EXCLUDE constraint)

    Errors:
      - booking_not_found_or_not_scheduled (Error): Booking not found or status is not 'scheduled'
          message: cancelBooking: booking {bookingId} not found or not in 'scheduled' status
      - tenant_isolation_error (Error): withTenant fails (tenant context issues)

    Side effects: Updates bookings table row (status and notes)
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['Booking', 'BookingStatus', 'BookingRow', 'CreateBookingArgs', 'RescheduleBookingArgs', 'rowToBooking', 'createBooking', 'Error', 'PostgreSQL Error', 'getBookingById', 'listScheduledBookingsForResource', 'listScheduledBookingsInWindow', 'rescheduleBooking', 'cancelBooking']
