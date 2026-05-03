# === Tenant Polling State Persistence (src_persistence_tenant-polling-state) v1 ===
#  Dependencies: ../domain/types, ./tenant-context
# Per-tenant polling cursor and error state persistence layer. Manages last-fetched position tracking for the inbound polling pipeline across (tenant, vendor, channel) triples. Stores cursor positions, timestamps, error messages, and consecutive error counts in the tenant_polling_state table.

# Module invariants:
#   - All database operations execute within tenant-scoped context via withTenant
#   - Primary key constraint on (tenant_id, vendor, channel) enforces uniqueness
#   - Error messages are truncated to maximum 1000 characters on write
#   - consecutive_errors is reset to 0 on success, incremented on failure
#   - Success operations clear all error fields (last_error, last_error_at, consecutive_errors)
#   - Failure operations do NOT modify cursor or last_polled_at fields

class PollingState:
    """Domain model representing the polling state for a tenant-vendor-channel combination"""
    tenantId: TenantId                       # required, Identifier of the tenant owning this polling state
    vendor: string                           # required, External vendor/integration identifier
    channel: string                          # required, Communication channel within the vendor (e.g., email, SMS, chat)
    cursor: string | null                    # required, Opaque cursor string marking last successfully fetched position
    lastPolledAt: Date | null                # required, Timestamp of last successful poll
    lastError: string | null                 # required, Most recent error message (truncated to 1000 chars on write)
    lastErrorAt: Date | null                 # required, Timestamp of most recent error
    consecutiveErrors: number                # required, Count of consecutive failures since last success

class Row:
    """Database row structure with snake_case column names from tenant_polling_state table"""
    tenant_id: string                        # required, Database tenant identifier column
    vendor: string                           # required, Vendor identifier column
    channel: string                          # required, Channel identifier column
    cursor: string | null                    # required, Cursor position column
    last_polled_at: Date | null              # required, Last poll timestamp column
    last_error: string | null                # required, Last error message column
    last_error_at: Date | null               # required, Last error timestamp column
    consecutive_errors: number               # required, Consecutive error count column

TenantId = primitive  # Branded string type for tenant identifiers (imported from domain/types)

def rowToState(
    row: Row,
) -> PollingState:
    """
    Transforms database row (snake_case) to domain model (camelCase). Casts tenant_id string to TenantId branded type.

    Preconditions:
      - row must have all required fields populated (tenant_id, vendor, channel, consecutive_errors)
      - row.tenant_id must be a valid string (will be cast to TenantId)

    Postconditions:
      - Returns PollingState with all fields mapped from row
      - tenant_id is cast to TenantId type
      - All null fields remain null in output

    Side effects: none
    Idempotent: no
    """
    ...

async def getPollingState(
    tenantId: TenantId,
    vendor: string,
    channel: string,
) -> Promise<PollingState | null>:
    """
    Retrieves polling state for a specific tenant-vendor-channel triple. Returns null if no state exists. Queries tenant_polling_state table within tenant-scoped database context.

    Preconditions:
      - tenantId must be valid for withTenant context resolution
      - vendor and channel are used as-is in SQL WHERE clause (SQL injection protected by parameterization)

    Postconditions:
      - Returns PollingState if matching row exists
      - Returns null if no matching row found
      - Query filters by vendor=$1 AND channel=$2 (does NOT filter by tenant_id in WHERE — relies on tenant-scoped connection)

    Errors:
      - database_error (Error): Database query fails (connection error, table missing, etc.)
      - tenant_context_error (Error): withTenant fails to resolve tenant database context

    Side effects: none
    Idempotent: no
    """
    ...

async def recordPollingSuccess(
    tenantId: TenantId,
    vendor: string,
    channel: string,
    cursor: string,
) -> Promise<void>:
    """
    Records successful poll completion. Upserts tenant_polling_state row: sets cursor, last_polled_at=now(), clears error fields, resets consecutive_errors to 0. Uses INSERT...ON CONFLICT to handle both creation and update.

    Preconditions:
      - tenantId must be valid for withTenant context
      - cursor is stored as-is (no truncation or validation)

    Postconditions:
      - Row exists in tenant_polling_state for (tenantId, vendor, channel)
      - cursor = provided cursor value
      - last_polled_at = current timestamp (now())
      - last_error = NULL
      - last_error_at = NULL
      - consecutive_errors = 0

    Errors:
      - database_error (Error): Database write fails (constraint violation, connection error, etc.)
      - tenant_context_error (Error): withTenant fails to resolve tenant database context

    Side effects: none
    Idempotent: yes
    """
    ...

async def recordPollingFailure(
    tenantId: TenantId,
    vendor: string,
    channel: string,
    error: string,
) -> Promise<void>:
    """
    Records polling failure. Upserts tenant_polling_state row: sets last_error (truncated to 1000 chars), last_error_at=now(), increments consecutive_errors. Does NOT update cursor or last_polled_at. Uses INSERT...ON CONFLICT.

    Preconditions:
      - tenantId must be valid for withTenant context
      - error string will be truncated to first 1000 characters via error.slice(0, 1000)

    Postconditions:
      - Row exists in tenant_polling_state for (tenantId, vendor, channel)
      - last_error = error.slice(0, 1000)
      - last_error_at = current timestamp (now())
      - consecutive_errors incremented by 1 (or set to 1 if new row)
      - cursor and last_polled_at remain unchanged if row existed

    Errors:
      - database_error (Error): Database write fails (constraint violation, connection error, etc.)
      - tenant_context_error (Error): withTenant fails to resolve tenant database context

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['PollingState', 'Row', 'rowToState', 'getPollingState', 'Error', 'recordPollingSuccess', 'recordPollingFailure']
