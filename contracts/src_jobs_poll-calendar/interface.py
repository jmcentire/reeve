# === Calendar Polling Orchestration (src_jobs_poll-calendar) v1 ===
#  Dependencies: ../adapters/calendar/inbound-interface.js, ../domain/types.js, ../observability/logger.js, ../persistence/tenant-polling-state.js, ./calendar-ingest.js, ./poll-gmail.js
# Orchestrates scheduled calendar polling across all tenants with Google OAuth credentials. Queries tenants with the 'google' vendor, applies backoff logic via polling state, and delegates to calendar-ingest for each eligible tenant. Aggregates results and captures per-tenant errors. Mirrors the architecture of poll-gmail with channel-agnostic backoff predicates.

# Module invariants:
#   - VENDOR constant is always 'google'
#   - OAuth credential type queried is always 'oauth_access_token'
#   - Tenant failures during ingestCalendar do not halt the polling cycle; errors are captured and logged
#   - tenantsPolled + tenantsSkipped + errors.length == tenantsConsidered (all tenants are accounted for)
#   - shouldPollNow backoff predicate is channel-agnostic and reused from poll-gmail module
#   - Each tenant is processed sequentially (for loop, no parallelization)
#   - Error messages are extracted via 'err instanceof Error ? err.message : String(err)' pattern

class PollAllCalendarArgs:
    """Input arguments for pollAllTenantsForCalendar; wraps the calendar fetcher adapter."""
    fetcher: CalendarFetcher                 # required, Adapter for fetching calendar events from external provider

class PollAllCalendarResult:
    """Aggregated polling cycle results: counts of tenants processed, events inserted/updated, and per-tenant errors."""
    tenantsConsidered: number                # required, Total number of tenants with google vendor OAuth tokens
    tenantsPolled: number                    # required, Count of tenants successfully polled (ingestCalendar completed without exception)
    tenantsSkipped: number                   # required, Count of tenants skipped due to shouldPollNow backoff predicate
    totalInserted: number                    # required, Sum of inserted events across all polled tenants
    totalUpdated: number                     # required, Sum of updated events across all polled tenants
    errors: Array<CalendarPollError>         # required, List of tenants that failed during ingestCalendar with error messages

class CalendarPollError:
    """Per-tenant error record captured during polling cycle."""
    tenantId: TenantId                       # required, Tenant identifier that experienced the error
    error: string                            # required, Error message string extracted from exception

class CalendarFetcher:
    """External adapter interface for fetching calendar events (imported from inbound-interface)."""
    pass

TenantId = primitive  # Domain type representing a tenant identifier (imported from domain/types).

async def pollAllTenantsForCalendar(
    args: PollAllCalendarArgs,
) -> Promise<PollAllCalendarResult>:
    """
    Entry point for scheduled calendar polling. Retrieves all tenants with google OAuth credentials, filters by backoff state, ingests calendar events for each eligible tenant, and returns aggregated metrics. Errors per tenant are captured and logged but do not halt the cycle.

    Preconditions:
      - args.fetcher must be a valid CalendarFetcher implementation
      - Database connection must be available for listTenantsWithVendor and getPollingState queries
      - CALENDAR_CHANNEL constant must be defined in calendar-ingest module

    Postconditions:
      - result.tenantsConsidered equals the count of tenants returned by listTenantsWithVendor(VENDOR, 'oauth_access_token')
      - result.tenantsPolled + result.tenantsSkipped + result.errors.length == result.tenantsConsidered
      - All tenants where shouldPollNow(state) returns false are counted in tenantsSkipped
      - All tenants successfully processed via ingestCalendar are counted in tenantsPolled
      - All tenants that throw during ingestCalendar are recorded in errors array with tenantId and error message
      - totalInserted is the sum of all result.inserted values from successful ingestCalendar calls
      - totalUpdated is the sum of all result.updated values from successful ingestCalendar calls

    Errors:
      - ListTenantsFailure (Error): listTenantsWithVendor throws or rejects
          message: Database query for tenant list failed
      - GetPollingStateFailure (Error): getPollingState throws or rejects for a tenant
          message: Failed to retrieve polling state for tenant

    Side effects: Queries database for tenant list with google vendor via listTenantsWithVendor, Queries database for polling state per tenant via getPollingState, Calls ingestCalendar which writes calendar events to database and updates polling state, Logs warnings via logger.warn for each tenant that fails during ingestCalendar
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['PollAllCalendarArgs', 'PollAllCalendarResult', 'CalendarPollError', 'CalendarFetcher', 'pollAllTenantsForCalendar', 'Error']
