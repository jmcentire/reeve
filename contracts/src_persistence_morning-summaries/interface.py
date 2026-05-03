# === Morning Summary Persistence (src_persistence_morning-summaries) v1 ===
#  Dependencies: ../domain/types, ./operator-chat, ./tenant-context
# Audit persistence for morning summaries sent to tenants. Uses (tenant_id, local_date) as an idempotency key enforced by primary key constraint. If a row exists for today's local date in the operator's timezone, the cycle skips that tenant. Provides idempotent recording and existence checks.

# Module invariants:
#   - Primary key (tenant_id, local_date) enforces idempotency — at most one summary per tenant per local date
#   - sent_at timestamp is set by database default on insert
#   - xmax='0' indicates a newly created row, xmax>'0' indicates an existing row was returned by ON CONFLICT
#   - All database operations are scoped to a tenant via withTenant helper

class MorningSummaryRecord:
    """Domain model for a morning summary record"""
    tenantId: TenantId                       # required, Tenant identifier
    localDate: string                        # required, Local date in YYYY-MM-DD format
    sentAt: Date                             # required, Timestamp when summary was sent
    bodyText: string                         # required, Body content of the summary
    sentToEmail: string | null               # required, Email address the summary was sent to, if any
    chatTurnId: ChatTurnId | null            # required, Associated chat turn ID, if any
    metrics: Record<string, unknown>         # required, Additional metrics data

class Row:
    """Database row representation with snake_case fields"""
    tenant_id: string                        # required
    local_date: string                       # required
    sent_at: Date                            # required
    body_text: string                        # required
    sent_to_email: string | null             # required
    chat_turn_id: string | null              # required
    metrics: Record<string, unknown>         # required

class RecordSummaryArgs:
    """Arguments for recording a morning summary"""
    localDate: string                        # required, Local date in YYYY-MM-DD format
    bodyText: string                         # required, Body content of the summary
    sentToEmail: string | null               # required, Email address the summary was sent to
    chatTurnId: ChatTurnId | null            # required, Associated chat turn ID
    metrics: Record<string, unknown>         # required, Additional metrics data

TenantId = primitive  # Tenant identifier (imported from domain types)

ChatTurnId = primitive  # Chat turn identifier (imported from operator-chat)

OperatorId = primitive  # Operator identifier (imported from domain types)

def rowToRecord(
    row: Row,
) -> MorningSummaryRecord:
    """
    Transforms a database row with snake_case fields into a domain MorningSummaryRecord with camelCase fields. Performs type casting for TenantId and ChatTurnId.

    Preconditions:
      - row must have all required fields (tenant_id, local_date, sent_at, body_text, sent_to_email, chat_turn_id, metrics)

    Postconditions:
      - Returns a MorningSummaryRecord with camelCase field names
      - chatTurnId is null if row.chat_turn_id is null or falsy, otherwise cast to ChatTurnId
      - tenantId is cast to TenantId type
      - All other fields are copied directly

    Side effects: none
    Idempotent: yes
    """
    ...

async def recordMorningSummary(
    tenantId: TenantId,
    args: RecordSummaryArgs,
) -> Promise<{ record: MorningSummaryRecord; created: boolean }>:
    """
    Idempotently records a morning summary for a tenant and local date. Uses INSERT ... ON CONFLICT to ensure idempotency based on (tenant_id, local_date) primary key. Returns the record (existing or new) and a flag indicating whether it was newly created. Uses xmax=0 to detect creation.

    Preconditions:
      - tenantId must be valid
      - args.localDate must be in YYYY-MM-DD format
      - Database client must be available via withTenant

    Postconditions:
      - A row exists in tenant_morning_summaries for (tenantId, args.localDate)
      - Returns the persisted record as MorningSummaryRecord
      - created=true if this call inserted a new row (xmax='0')
      - created=false if a row already existed for this (tenant_id, local_date)

    Errors:
      - NoRowReturned (Error): Database query returns no rows
          message: recordMorningSummary returned no row
      - DatabaseError (Error): Database query fails (connection, constraint violation, etc.)

    Side effects: Writes to tenant_morning_summaries table via INSERT ... ON CONFLICT, May create a new row or return existing row based on PK conflict
    Idempotent: yes
    """
    ...

async def hasSummaryForLocalDate(
    tenantId: TenantId,
    localDate: string,
) -> Promise<boolean>:
    """
    Checks whether a morning summary exists for the given tenant and local date. Returns true if at least one row exists, false otherwise.

    Preconditions:
      - tenantId must be valid
      - Database client must be available via withTenant

    Postconditions:
      - Returns true if a row exists in tenant_morning_summaries for the given localDate (for this tenant)
      - Returns false if no such row exists
      - Returns false if query result is missing or malformed

    Errors:
      - DatabaseError (Error): Database query fails (connection error, etc.)

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['MorningSummaryRecord', 'Row', 'RecordSummaryArgs', 'rowToRecord', 'recordMorningSummary', 'Error', 'hasSummaryForLocalDate']
