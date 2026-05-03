# === Operator Session Persistence (src_persistence_sessions) v1 ===
#  Dependencies: ../domain/types, ../web/auth/tokens, ./auth-pool
# Manages operator authentication sessions with token-based validation, automatic expiry (90-day absolute, 30-day inactivity), and revocation. Sessions are created and validated via the privileged auth pool to ensure operator+tenant identity is confirmed before tenant context is established. Provides CRUD operations for operator_sessions table including last_seen_at tracking and multi-session revocation.

# Module invariants:
#   - DEFAULT_ABSOLUTE_TTL_MS = 90 * 24 * 60 * 60 * 1000 (7776000000 ms = 90 days)
#   - INACTIVITY_TTL_MS = 30 * 24 * 60 * 60 * 1000 (2592000000 ms = 30 days)
#   - Token plaintext is only returned once from createSession; database stores only token_hash
#   - Session validation enforces both absolute expiry (expires_at) and inactivity expiry (last_seen_at within 30 days)
#   - All database operations use privileged auth pool (getAuthPool()) to bypass RLS since session validation happens before tenant context is established
#   - revoked_at IS NULL is required for session to be valid; revoke operations are idempotent (WHERE revoked_at IS NULL)

SessionId = primitive  # Branded string type for session identifiers

class OperatorSession:
    """Domain representation of an authenticated operator session with identity, timestamps, and revocation status"""
    id: SessionId                            # required, Unique session identifier
    operatorId: OperatorId                   # required, Authenticated operator ID
    tenantId: TenantId                       # required, Tenant scope for this session
    createdAt: Date                          # required, Session creation timestamp
    expiresAt: Date                          # required, Absolute expiry timestamp (90 days default)
    lastSeenAt: Date                         # required, Last activity timestamp for inactivity expiry
    revokedAt: Date | null                   # required, Revocation timestamp if session was explicitly revoked

class SessionRow:
    """Database row representation with snake_case column names"""
    id: string                               # required
    operator_id: string                      # required
    tenant_id: string                        # required
    created_at: Date                         # required
    expires_at: Date                         # required
    last_seen_at: Date                       # required
    revoked_at: Date | null                  # required

class CreateSessionArgs:
    """Arguments for creating a new operator session with optional metadata and TTL override"""
    operatorId: OperatorId                   # required, Confirmed operator identity
    tenantId: TenantId                       # required, Confirmed tenant scope
    ipAddress: string | null = None          # optional, Client IP address for audit trail
    userAgent: string | null = None          # optional, Client user agent for audit trail
    absoluteTtlMs: number = 7776000000       # optional, Override default 90-day absolute TTL (milliseconds)

class CreatedSession:
    """Result of session creation containing plaintext token (returned once only) and metadata"""
    token: string                            # required, Plaintext token to set as cookie value once
    sessionId: SessionId                     # required, Database session ID
    expiresAt: Date                          # required, Absolute expiry timestamp

def sessionId(
    s: string,
) -> SessionId:
    """
    Type constructor that casts a string to a branded SessionId type

    Postconditions:
      - Returns input string cast to SessionId branded type

    Side effects: none
    Idempotent: no
    """
    ...

def rowToSession(
    row: SessionRow,
) -> OperatorSession:
    """
    Transforms a database SessionRow (snake_case) into domain OperatorSession (camelCase) by applying type constructors and copying timestamps

    Postconditions:
      - Returns OperatorSession with id, operatorId, and tenantId as branded types
      - All Date fields (createdAt, expiresAt, lastSeenAt, revokedAt) are copied from row

    Side effects: none
    Idempotent: no
    """
    ...

async def createSession(
    args: CreateSessionArgs,
) -> Promise<CreatedSession>:
    """
    Creates a new operator session by generating a random token, hashing it, inserting into operator_sessions table via auth pool, and returning plaintext token with session metadata. Uses 90-day default absolute TTL unless overridden.

    Preconditions:
      - args.operatorId must be a valid confirmed operator ID
      - args.tenantId must be a valid confirmed tenant ID

    Postconditions:
      - Inserts one row into operator_sessions table with hashed token
      - Returns plaintext token (only time it is visible)
      - expiresAt is set to now + absoluteTtlMs (default 90 days)
      - ipAddress and userAgent are stored as audit metadata

    Errors:
      - no_row_returned (Error): INSERT returns no row (result.rows[0]?.id is falsy)
          message: insert session returned no row

    Side effects: Dynamically imports '../web/auth/tokens.js' to get generateToken function, Inserts row into operator_sessions table via auth pool
    Idempotent: no
    """
    ...

async def validateSession(
    token: string,
) -> Promise<OperatorSession | null>:
    """
    Validates a plaintext session token by hashing it, querying operator_sessions for matching non-revoked, non-expired (absolute and inactivity) session, updating last_seen_at to now, and returning the session. Returns null if invalid, expired, or revoked.

    Postconditions:
      - If valid session found: last_seen_at is updated to now in database
      - If valid session found: returns OperatorSession with updated last_seen_at
      - Returns null if token_hash not found, revoked_at is set, expires_at <= now, or last_seen_at older than 30 days

    Side effects: Updates last_seen_at column in operator_sessions table for matched session
    Idempotent: no
    """
    ...

async def revokeSession(
    id: SessionId,
    reason: string = None,
) -> Promise<void>:
    """
    Revokes a single session by setting revoked_at to now and storing optional reason. Only updates if session is not already revoked (revoked_at IS NULL).

    Postconditions:
      - If session with id exists and revoked_at IS NULL: revoked_at set to now, revoked_reason set to reason or null
      - If session already revoked or id not found: no rows updated

    Side effects: Updates revoked_at and revoked_reason columns in operator_sessions table
    Idempotent: yes
    """
    ...

async def revokeAllForOperator(
    operatorIdValue: OperatorId,
    reason: string = None,
) -> Promise<void>:
    """
    Revokes all non-revoked sessions for a given operator by setting revoked_at to now and storing optional reason. Used for operator logout-all or account suspension scenarios.

    Postconditions:
      - All sessions matching operator_id with revoked_at IS NULL are updated with revoked_at = now, revoked_reason = reason or null
      - If no matching sessions found: no rows updated

    Side effects: Updates revoked_at and revoked_reason columns in operator_sessions table for all matching sessions
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['OperatorSession', 'SessionRow', 'CreateSessionArgs', 'CreatedSession', 'sessionId', 'rowToSession', 'createSession', 'Error', 'validateSession', 'revokeSession', 'revokeAllForOperator']
