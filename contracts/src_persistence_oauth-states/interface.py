# === OAuth State Token Persistence (src_persistence_oauth-states) v1 ===
#  Dependencies: ../domain/types, ../web/auth/tokens, ./tenant-context, ./auth-pool
# Manages OAuth state token lifecycle for CSRF protection. Issues single-use 256-bit random state tokens (hashed at rest) before OAuth redirects, and atomically redeems them on callback with 5-minute default expiry. Ensures vendor-agnostic OAuth flow security by verifying operator, vendor, and time constraints.

# Module invariants:
#   - DEFAULT_TTL_MS = 300000 (5 minutes in milliseconds)
#   - State tokens are always 256-bit random values
#   - State tokens are hashed using hashToken() before storage
#   - Plaintext state tokens are never persisted to database
#   - Each state token can only be redeemed once (single-use)
#   - Expired tokens (expires_at <= now()) cannot be redeemed
#   - Already-redeemed tokens (redeemed_at IS NOT NULL) cannot be redeemed again
#   - Redemption requires exact match on state_hash, operator_id, and vendor
#   - issueOauthState uses tenant-scoped connection (respects RLS)
#   - redeemOauthState uses auth pool (bypasses RLS for CSRF verification)

class OauthPendingState:
    """Represents a redeemed or pending OAuth state token record"""
    id: string                               # required, Unique identifier for the state record
    tenantId: TenantId                       # required, Tenant owning this OAuth flow
    operatorId: OperatorId                   # required, Operator initiating the OAuth flow
    vendor: string                           # required, OAuth vendor identifier
    redirectUri: string                      # required, URI to redirect to after OAuth callback
    expiresAt: Date                          # required, Expiration timestamp for the state token
    redeemedAt: Date | null                  # required, Timestamp when token was redeemed, null if not yet redeemed

class IssueOauthStateArgs:
    """Arguments for issuing a new OAuth state token"""
    tenantId: TenantId                       # required, Tenant ID for tenant-scoped storage
    operatorId: OperatorId                   # required, Operator initiating OAuth flow
    vendor: string                           # required, OAuth vendor name
    redirectUri: string                      # required, Callback URI after OAuth completion
    ttlMs: number = None                     # optional, Time-to-live in milliseconds, defaults to 300000 (5 minutes)

class IssuedOauthState:
    """Newly issued OAuth state token with plaintext state value"""
    id: string                               # required, Database record ID
    state: string                            # required, Plaintext state token to embed in OAuth URL (256-bit random)
    expiresAt: Date                          # required, When this state token expires

class StateRow:
    """Database row representation for oauth_pending_states table"""
    id: string                               # required
    tenant_id: string                        # required
    operator_id: string                      # required
    vendor: string                           # required
    redirect_uri: string                     # required
    expires_at: Date                         # required
    redeemed_at: Date | null                 # required

TenantId = primitive  # Domain type identifier for tenant

OperatorId = primitive  # Domain type identifier for operator

async def issueOauthState(
    args: IssueOauthStateArgs,
) -> Promise<IssuedOauthState>:
    """
    Issues a new single-use OAuth state token. Generates a 256-bit random plaintext token, hashes it for storage, inserts a record into oauth_pending_states table via tenant-scoped connection, and returns the plaintext token with metadata. The plaintext is only returned once and never stored.

    Preconditions:
      - args.tenantId must be a valid tenant identifier
      - args.operatorId must be a valid operator identifier
      - args.vendor must be a non-empty string
      - args.redirectUri must be a valid URI string
      - Database connection must be available via withTenant

    Postconditions:
      - A new record is inserted into oauth_pending_states table with hashed token
      - Returns unique ID, plaintext state token, and expiration timestamp
      - State token is 256-bit cryptographically random value
      - expiresAt is set to current time + ttlMs (default 300000ms)
      - Record is tenant-scoped and unexpired
      - redeemed_at is initially NULL

    Errors:
      - InsertReturnedNoRow (Error): Database INSERT returns no rows
          message: insert oauth_pending_state returned no row
      - DatabaseConnectionError (Error): withTenant fails to establish database connection
      - InvalidTenantId (Error): args.tenantId does not correspond to valid tenant

    Side effects: Writes to oauth_pending_states table, Dynamically imports '../web/auth/tokens.js' module, Calls generateToken() to create random token, Executes SQL INSERT within tenant-scoped transaction
    Idempotent: no
    """
    ...

async def redeemOauthState(
    args: { state: string; expectedOperatorId: OperatorId; expectedVendor: string },
) -> Promise<OauthPendingState | null>:
    """
    Atomically redeems a single-use OAuth state token. Hashes the plaintext state, performs an UPDATE that sets redeemed_at to NOW() only if the token matches expectedOperatorId, expectedVendor, is unredeemed (redeemed_at IS NULL), and unexpired (expires_at > now()). Uses auth pool to bypass RLS for CSRF verification independent of session state. Returns the full state record on success, null if token is invalid/expired/already-redeemed.

    Preconditions:
      - args.state must be a valid plaintext state token string
      - args.expectedOperatorId must be a valid OperatorId
      - args.expectedVendor must be a non-empty string
      - Auth pool must be accessible via getAuthPool()

    Postconditions:
      - If matching unredeemed unexpired token found: sets redeemed_at to current timestamp and returns OauthPendingState
      - If no match (wrong hash, wrong operator, wrong vendor, already redeemed, or expired): returns null without side effects
      - Redemption is atomic via UPDATE ... WHERE ... RETURNING query
      - Token can only be redeemed once (single-use guarantee)
      - Bypasses Row-Level Security for cross-tenant CSRF verification

    Errors:
      - DatabaseQueryError (Error): Database query execution fails
      - AuthPoolUnavailable (Error): getAuthPool() import or invocation fails

    Side effects: Updates redeemed_at column in oauth_pending_states table if conditions met, Dynamically imports './auth-pool.js' module, Calls getAuthPool() to obtain database connection pool, Executes SQL UPDATE with WHERE conditions and RETURNING clause
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['OauthPendingState', 'IssueOauthStateArgs', 'IssuedOauthState', 'StateRow', 'issueOauthState', 'Error', 'redeemOauthState']
