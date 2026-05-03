# === Authentication Events Persistence (src_persistence_auth-events) v1 ===
#  Dependencies: ../domain/types, ./auth-pool
# Append-only audit log for authentication-flow events. Handles events that occur outside tenant context (signup, login attempts to unknown emails, magic-link issuance to unverified addresses). Writes to a dedicated auth_events table via the auth database pool.

# Module invariants:
#   - auth_events is an append-only table; no updates or deletes occur through this interface
#   - All authentication events are logged outside tenant context
#   - Payload is always stored as valid JSONB (empty object if not provided)
#   - Optional fields consistently map to SQL NULL when not provided

class AppendAuthEventArgs:
    """Input structure for appending an authentication event to the audit log"""
    eventType: string                        # required, Type of authentication event (e.g., 'login_attempt', 'signup', 'magic_link_issued')
    actor: string                            # required, The entity performing the action
    email: string | null = None              # optional, Email address associated with the event, if any
    operatorId: OperatorId | null = None     # optional, Operator identifier if event is operator-initiated
    tenantId: TenantId | null = None         # optional, Tenant identifier if event is associated with a tenant
    correlationId: string | null = None      # optional, Correlation ID for tracing related events across the flow
    ipAddress: string | null = None          # optional, IP address of the client initiating the event
    userAgent: string | null = None          # optional, User agent string of the client browser/application
    payload: Record<string, unknown> = None  # optional, Additional event-specific data stored as JSONB

OperatorId = primitive  # Domain type for operator identifiers (imported from ../domain/types)

TenantId = primitive  # Domain type for tenant identifiers (imported from ../domain/types)

async def appendAuthEvent(
    args: AppendAuthEventArgs,
) -> void:
    """
    Appends an authentication event to the auth_events audit log table. Inserts a record with all provided fields, converting optional fields to null and serializing the payload as JSONB.

    Preconditions:
      - args.eventType must be a valid string (non-empty implied by business logic)
      - args.actor must be a valid string (non-empty implied by business logic)
      - Auth database pool must be available via getAuthPool()
      - auth_events table must exist with columns: event_type, actor, email, operator_id, tenant_id, correlation_id, ip_address, user_agent, payload (jsonb)

    Postconditions:
      - A new row is inserted into auth_events table with all provided fields
      - Optional fields (email, operatorId, tenantId, correlationId, ipAddress, userAgent) are stored as null if not provided
      - payload is serialized as JSON string and stored as JSONB (empty object {} if not provided)
      - Event is permanently recorded in append-only audit log

    Errors:
      - DatabaseConnectionError (Runtime database error): getAuthPool() fails to provide a valid connection
      - SQLInsertError (Database query error): INSERT statement fails (e.g., constraint violation, table doesn't exist, invalid column types)
      - JSONSerializationError (Serialization error): JSON.stringify(args.payload) fails (e.g., circular reference)

    Side effects: Writes to auth_events database table, Executes SQL INSERT statement via database connection pool
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['AppendAuthEventArgs', 'appendAuthEvent', 'Runtime database error', 'Database query error', 'Serialization error']
