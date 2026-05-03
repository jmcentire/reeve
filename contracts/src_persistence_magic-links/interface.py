# === Magic Link Persistence (src_persistence_magic-links) v1 ===
#  Dependencies: ../web/auth/tokens.js, ./auth-pool.js
# Manages magic-link authentication tokens with single-use enforcement via atomic database updates. Issues tokens for signup/login purposes and redeems them atomically, ensuring tokens can only be used once before expiration. Uses privileged auth pool without tenant isolation.

# Module invariants:
#   - DEFAULT_TTL_MS = 900000 (15 minutes)
#   - All database operations use privileged auth pool (no RLS, no tenant_id)
#   - Token hashes are stored, never plaintext tokens
#   - Single-use enforcement: WHERE redeemed_at IS NULL AND expires_at > now() ensures atomic redemption
#   - A second redemption attempt will match zero rows and return null

class MagicLinkPurpose(Enum):
    """The intended use of a magic link"""
    signup = "signup"
    login = "login"

class MagicLink:
    """Public-facing magic link domain object with camelCase fields"""
    id: string                               # required, Unique identifier for the magic link
    email: string                            # required, Email address associated with the magic link
    purpose: MagicLinkPurpose                # required, Whether this link is for signup or login
    pendingSignupPayload: Record<string, unknown> | null # required, Optional structured data for signup flow
    createdAt: Date                          # required, Timestamp when the magic link was created
    expiresAt: Date                          # required, Timestamp when the magic link expires
    redeemedAt: Date | null                  # required, Timestamp when redeemed, or null if not yet redeemed

class MagicLinkRow:
    """Internal database row representation with snake_case fields"""
    id: string                               # required
    email: string                            # required
    purpose: MagicLinkPurpose                # required
    pending_signup_payload: Record<string, unknown> | null # required
    created_at: Date                         # required
    expires_at: Date                         # required
    redeemed_at: Date | null                 # required

class IssueMagicLinkArgs:
    """Arguments for issuing a new magic link"""
    email: string                            # required, Email address to issue the link for
    purpose: MagicLinkPurpose                # required, Whether for signup or login
    pendingSignupPayload: Record<string, unknown> = None # optional, Optional structured data for signup
    ipAddress: string | null = None          # optional, IP address of the requester
    ttlMs: number = None                     # optional, Time-to-live in milliseconds (default 15 minutes)

class IssuedMagicLink:
    """Result of issuing a magic link, includes plaintext token shown once"""
    id: string                               # required, Database ID of the created magic link
    token: string                            # required, Plaintext token (unhashed) to be shown to user once
    expiresAt: Date                          # required, Timestamp when the link expires

def rowToMagicLink(
    row: MagicLinkRow,
) -> MagicLink:
    """
    Transforms a database row (snake_case) to the public domain object (camelCase). Pure mapping function with no side effects.

    Postconditions:
      - Returns MagicLink with all fields mapped from row
      - pending_signup_payload maps to pendingSignupPayload
      - created_at maps to createdAt
      - expires_at maps to expiresAt
      - redeemed_at maps to redeemedAt

    Side effects: none
    Idempotent: yes
    """
    ...

async def issueMagicLink(
    args: IssueMagicLinkArgs,
) -> IssuedMagicLink:
    """
    Issues a new magic link by generating a token, hashing it, and inserting a record into the database. Returns the plaintext token (shown once) and metadata. Uses lazy-import to avoid circular dependencies.

    Preconditions:
      - args.email must be a valid string
      - args.purpose must be 'signup' or 'login'

    Postconditions:
      - A new row is inserted into magic_links table
      - Token is hashed before storage (tokenHash = hashToken(token))
      - expiresAt = now + (args.ttlMs ?? 900000)
      - Returns plaintext token and database ID
      - pending_signup_payload is JSON-stringified if present, else null

    Errors:
      - insert_no_row (Error): Database INSERT returns no row
          message: insert magic_link returned no row
      - database_error (DatabaseError): Database query fails (connection, constraint violation, etc.)

    Side effects: Inserts row into magic_links table via privileged auth pool, Lazy-imports ../web/auth/tokens.js generateToken function
    Idempotent: no
    """
    ...

async def redeemMagicLink(
    token: string,
    ipAddress: string | null = None,
) -> MagicLink | null:
    """
    Atomically redeems a magic link by updating its redeemed_at timestamp. Returns the MagicLink object if the token is valid, unredeemed, and unexpired; otherwise returns null. Single-use is enforced via WHERE redeemed_at IS NULL AND expires_at > now().

    Preconditions:
      - token must be a valid string

    Postconditions:
      - If valid & unredeemed & unexpired: sets redeemed_at = now(), redeemed_ip = ipAddress, returns MagicLink
      - If expired, already-redeemed, or invalid token: returns null without updating
      - Atomic operation: second redemption attempt will find zero rows and return null

    Errors:
      - database_error (DatabaseError): Database query fails

    Side effects: Updates magic_links row: sets redeemed_at and redeemed_ip if conditions met
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['MagicLinkPurpose', 'MagicLink', 'MagicLinkRow', 'IssueMagicLinkArgs', 'IssuedMagicLink', 'rowToMagicLink', 'issueMagicLink', 'Error', 'DatabaseError', 'redeemMagicLink']
