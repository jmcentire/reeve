# === Builtin Projections (src_plugins_projections_builtin) v1 ===
#  Dependencies: ../../domain/types.js, ../../persistence/tenant-context.js, ./registry.js
# First-party projection functions providing read-only, tenant-scoped views over Reeve's persistence layer. Registers three T0 (metadata-only, non-PII) projections: customers.list, messages.metadata, and events.tenant_summary. Each projection executes SQL queries through the withTenant context and returns transformed data. Includes helper utilities readNumber and readDate for validating and coercing projection arguments.

# Module invariants:
#   - All registered projections are classified as minimumTier: 'T0' (metadata-only, non-PII)
#   - All projections execute within a withTenant(tenantId, ...) context for tenant isolation
#   - All SQL queries are read-only SELECT statements
#   - All date values returned to clients are converted to ISO 8601 strings via .toISOString()
#   - customers.list default limit: 100
#   - messages.metadata default limit: 200
#   - events.tenant_summary default since window: 24 hours (24 * 60 * 60 * 1000 ms)
#   - readNumber only accepts positive, finite numbers; zero and negative values fall back to default
#   - readDate returns null for non-string inputs or unparseable date strings

TenantId = primitive  # Type alias for tenant identifier, imported from domain/types.js

class ProjectionArgs:
    """Generic projection arguments passed to registered projection functions"""
    limit: unknown = None                    # optional, Optional result limit; validated by readNumber
    since: unknown = None                    # optional, Optional timestamp filter; validated by readDate

class CustomerListResult:
    """Result item from customers.list projection"""
    id: string                               # required
    displayName: string | null               # required
    status: string                           # required
    createdAt: string                        # required, ISO 8601 timestamp string

class MessageMetadataResult:
    """Result item from messages.metadata projection (excludes body text)"""
    id: string                               # required
    conversationId: string                   # required
    customerId: string                       # required
    channel: string                          # required
    direction: string                        # required
    receivedAt: string                       # required, ISO 8601 timestamp string
    externalVendor: string | null            # required

class EventSummaryResult:
    """Result item from events.tenant_summary projection"""
    eventType: string                        # required
    count: number                            # required

def readNumber(
    value: unknown,
    fallback: number,
) -> number:
    """
    Validates and coerces an unknown value to a positive finite number, returning a fallback if validation fails. Used to sanitize numeric arguments (like 'limit') from untrusted projection args.

    Preconditions:
      - fallback is a valid number (no validation on fallback in code)

    Postconditions:
      - Returns value if typeof value === 'number' AND Number.isFinite(value) AND value > 0
      - Returns fallback otherwise
      - Result is always a number (assumes fallback is valid)

    Side effects: none
    Idempotent: yes
    """
    ...

def readDate(
    value: unknown,
) -> Date | null:
    """
    Validates and parses an unknown value as a Date object. Returns null if value is not a string or if parsing results in an invalid date. Used to sanitize date arguments (like 'since') from untrusted projection args.

    Postconditions:
      - Returns null if typeof value !== 'string'
      - Returns null if new Date(value) produces invalid date (NaN timestamp)
      - Returns Date object if value is valid date string
      - Never throws an exception

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['ProjectionArgs', 'CustomerListResult', 'MessageMetadataResult', 'EventSummaryResult', 'readNumber', 'readDate']
