# === Gmail Polling Orchestration (src_jobs_poll-gmail) v1 ===
#  Dependencies: src/adapters/email/inbound-interface, src/domain/types, src/observability/logger, src/persistence/auth-pool, src/persistence/tenant-polling-state, src/jobs/email-ingest
# Orchestrates periodic polling of Gmail inboxes across all tenants with Google OAuth credentials. Implements exponential backoff for failing tenants (capped at 30 minutes), queries tenants via privileged cross-tenant database access, and delegates actual email ingestion to the email-ingest job. Designed to run on a 60-second scheduler tick without requiring pg-boss to be imported into the module itself.

# Module invariants:
#   - CHANNEL constant is always 'gmail_inbound'
#   - VENDOR constant is always 'google'
#   - BACKOFF_CAP_MINUTES is always 30
#   - Backoff window calculation: min(2^consecutiveErrors, 30) minutes
#   - pollAllTenantsForEmail always uses vendor='google' and credentialKey='oauth_access_token' for tenant discovery
#   - Tenant polling failures are logged but do not halt the overall polling cycle
#   - Concurrent invocations are safe due to idempotent ingestEmail implementation

class PollAllArgs:
    """Arguments for pollAllTenantsForEmail function"""
    fetcher: InboundEmailFetcher             # required, The email fetcher implementation used to retrieve inbound emails

class PollAllResult:
    """Result of a complete polling cycle across all tenants"""
    tenantsConsidered: number                # required, Total number of tenants found with Google OAuth credentials
    tenantsPolled: number                    # required, Number of tenants actually polled (not skipped by backoff)
    tenantsSkipped: number                   # required, Number of tenants skipped due to backoff window
    totalIngested: number                    # required, Sum of inserted emails across all successful tenant polls
    totalDuplicates: number                  # required, Sum of duplicate emails detected across all successful tenant polls
    errors: ReadonlyArray<PollError>         # required, Collection of errors encountered during the polling cycle

class PollError:
    """Error information for a single tenant polling failure"""
    tenantId: TenantId                       # required, The tenant that encountered the error
    error: string                            # required, Error message string

class PollingState:
    """External type from tenant-polling-state module representing the state of a tenant's polling history"""
    consecutiveErrors: number                # required, Count of consecutive errors for exponential backoff calculation
    lastErrorAt: Date | null = None          # optional, Timestamp of the most recent error, used for backoff window calculation

TenantId = primitive  # External type from domain/types representing a tenant identifier

class InboundEmailFetcher:
    """External interface from adapters/email/inbound-interface representing an email fetcher implementation"""
    pass

async def listTenantsWithVendor(
    vendor: string,
    credentialKey: string,
) -> Promise<readonly TenantId[]>:
    """
    Returns the set of tenant IDs that have a credential row for the given vendor and credential key. Privileged path that bypasses RLS so a single query covers all tenants. Used by the polling cycle to know which tenants to consider.

    Postconditions:
      - Returns a readonly array of distinct tenant IDs
      - Array contains only tenants with matching vendor and credentialKey in signet_vault_stub table

    Errors:
      - DatabaseQueryError (Error): If the database query fails or connection pool is unavailable

    Side effects: Executes SQL query against signet_vault_stub table via privileged pool (bypasses RLS)
    Idempotent: yes
    """
    ...

def shouldPollNow(
    state: PollingState | null,
    now: Date = new Date(),
) -> boolean:
    """
    Pure predicate that decides whether to poll a tenant given its current polling state. Returns true for tenants that have never polled, or are healthy (consecutiveErrors === 0), or whose exponential backoff window has elapsed. Backoff is calculated as min(2^consecutiveErrors, 30) minutes.

    Postconditions:
      - Returns true if state is null
      - Returns true if state.consecutiveErrors === 0
      - Returns true if state.lastErrorAt is null/undefined (defensive case)
      - Returns true if current time >= lastErrorAt + min(2^consecutiveErrors, 30) minutes
      - Returns false otherwise

    Side effects: none
    Idempotent: yes
    """
    ...

async def pollAllTenantsForEmail(
    args: PollAllArgs,
) -> Promise<PollAllResult>:
    """
    Runs one polling cycle across all tenants with Gmail credentials. Designed to be invoked by the scheduler every 60 seconds. Safe to invoke concurrently because ingestEmail is idempotent at the database level. For each tenant, checks backoff state, calls ingestEmail if eligible, and aggregates results. Errors are logged and collected but do not halt the cycle.

    Preconditions:
      - args.fetcher must be a valid InboundEmailFetcher implementation

    Postconditions:
      - Returns PollAllResult with tenantsConsidered === number of tenants found with Google oauth_access_token credentials
      - tenantsPolled + tenantsSkipped <= tenantsConsidered
      - totalIngested is the sum of result.inserted across all successful ingestions
      - totalDuplicates is the sum of result.duplicates across all successful ingestions
      - errors array contains one entry per tenant that threw an exception during ingestEmail

    Side effects: Calls listTenantsWithVendor('google', 'oauth_access_token'), For each tenant: calls getPollingState(tenantId, 'google', 'gmail_inbound'), For each eligible tenant: calls ingestEmail({ tenantId, fetcher }), Logs warnings via logger.warn for each tenant failure
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['PollAllArgs', 'PollAllResult', 'PollError', 'PollingState', 'InboundEmailFetcher', 'listTenantsWithVendor', 'Error', 'shouldPollNow', 'pollAllTenantsForEmail']
