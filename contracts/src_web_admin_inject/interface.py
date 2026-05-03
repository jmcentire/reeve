# === Admin Alert Injection Harness (src_web_admin_inject) v1 ===
#  Dependencies: node:crypto, hono
# Alert-injection harness for pre-launch operators to deliberately trip P1 conditions and verify pager wiring (BetterStack + PagerDuty/Pushover). Routes only register when ADMIN_INJECT_TOKEN is set AND NODE_ENV !== 'production'. Each inject flips an in-memory flag with auto-expiry; other parts of the app (e.g., /health/ready) consult isInjectedFailure(kind) to behave as if a dependency is failing. Includes cumulative cap: same kind cannot be active for more than MAX_CUMULATIVE_SECONDS (1800s) in any rolling 24-hour window. Process restart clears all flags.

# Module invariants:
#   - VALID_KINDS contains exactly ['health.db_unreachable']
#   - MAX_DURATION_SECONDS = 600 (10 minutes max inject duration)
#   - MAX_CUMULATIVE_SECONDS = 1800 (30 minutes total per 24h window)
#   - CUMULATIVE_WINDOW_MS = 86400000 (24 hours in milliseconds)
#   - DEFAULT_DURATION_SECONDS = 180 (3 minutes)
#   - MIN_TOKEN_LENGTH = 16 (minimum bearer token length)
#   - state Map contains InjectKind -> InjectState mappings for active injects
#   - cumulative Map contains InjectKind -> CumulativeWindow for tracking rolling window usage
#   - Process restart clears all in-memory state (state and cumulative Maps)
#   - All inject operations log at WARN level for audit trail
#   - Routes only available when ADMIN_INJECT_TOKEN set AND NODE_ENV !== 'production'

class InjectKind(Enum):
    """Type of failure that can be injected"""
    health.db_unreachable = "health.db_unreachable"

class InjectState:
    """State of an active inject with expiry time"""
    expiresAt: number                        # required, Epoch milliseconds when inject expires

class CumulativeWindow:
    """Per-kind running total of active inject seconds in the last 24h"""
    totalSeconds: number                     # required, Total seconds accumulated in current window
    windowStart: number                      # required, Epoch milliseconds when window started

class ActiveInject:
    """Active inject with remaining time"""
    kind: InjectKind                         # required, Type of injected failure
    remainingSeconds: number                 # required, Seconds until inject expires

class AdminInjectRoutesArgs:
    """Configuration for admin inject routes"""
    token: string                            # required, Bearer token for authentication

def isInjectedFailure(
    kind: InjectKind,
) -> boolean:
    """
    Checks if a failure is currently injected for the given kind. Lazily deletes expired entries.

    Postconditions:
      - Returns true if inject is active and not expired
      - Returns false if no inject exists or it has expired
      - Deletes expired state entries as side effect

    Side effects: mutates_state
    Idempotent: no
    """
    ...

def listActiveInjects() -> readonly ActiveInject[]:
    """
    Returns list of currently active injects with remaining seconds. Lazily deletes expired entries.

    Postconditions:
      - Returns array of ActiveInject objects with non-expired entries
      - Expired entries are removed from state
      - remainingSeconds is calculated as Math.ceil((expiresAt - now) / 1000)

    Side effects: mutates_state
    Idempotent: no
    """
    ...

def isInjectKind(
    value: string | undefined,
) -> boolean:
    """
    Type guard to check if a string is a valid InjectKind

    Postconditions:
      - Returns true if value is defined and in VALID_KINDS array
      - Returns false otherwise

    Side effects: none
    Idempotent: no
    """
    ...

def constantTimeStringEq(
    a: string,
    b: string,
) -> boolean:
    """
    Constant-time string comparison using crypto.timingSafeEqual to prevent timing attacks. Encodes strings to UTF-8 buffers before comparing byte lengths and content.

    Postconditions:
      - Returns false if byte lengths differ
      - Returns result of timingSafeEqual if lengths match
      - Timing is constant for strings of equal byte length

    Side effects: none
    Idempotent: no
    """
    ...

def wouldExceedCumulativeCap(
    kind: InjectKind,
    seconds: number,
) -> boolean:
    """
    Checks if adding seconds to a kind would exceed MAX_CUMULATIVE_SECONDS (1800) in the rolling 24-hour window. Resets window if it has rolled over.

    Postconditions:
      - Returns true if totalSeconds + seconds > MAX_CUMULATIVE_SECONDS
      - Returns false otherwise
      - Resets window to {totalSeconds: 0, windowStart: now} if no entry exists or window expired

    Side effects: mutates_state
    Idempotent: no
    """
    ...

def recordCumulative(
    kind: InjectKind,
    seconds: number,
) -> void:
    """
    Adds seconds to the cumulative total for a kind. Does nothing if no entry exists.

    Postconditions:
      - If entry exists, totalSeconds is incremented by seconds
      - If entry does not exist, no state change occurs

    Side effects: mutates_state
    Idempotent: no
    """
    ...

def adminInjectRoutes(
    args: AdminInjectRoutesArgs,
) -> Hono:
    """
    Creates Hono app with admin inject routes: GET /admin/inject/status, POST /admin/inject/:kind, DELETE /admin/inject/:kind. All routes protected by Bearer token authentication with constant-time comparison.

    Preconditions:
      - args.token.length >= MIN_TOKEN_LENGTH (16)

    Postconditions:
      - Returns configured Hono app with three routes
      - All routes under /admin/inject/* require Bearer token authentication
      - POST sets inject state with expiry and logs at WARN level
      - DELETE clears inject state and logs if state existed
      - GET returns list of active injects

    Errors:
      - token_too_short (Error): args.token.length < MIN_TOKEN_LENGTH
          message: admin inject token must be at least 16 characters
      - unauthorized (HTTP 401): Authorization header missing or does not match Bearer token
          response: {"error": "unauthorized"}
      - unknown_inject_kind (HTTP 400): kind parameter not in VALID_KINDS
          response: {"error": "unknown inject kind", "kind": "...", "valid": [...]}
      - duration_out_of_range (HTTP 400): requested duration <= 0 or > MAX_DURATION_SECONDS (600)
          response: {"error": "duration out of range", "min": 1, "max": 600}
      - cumulative_cap_exceeded (HTTP 429): Adding requested seconds would exceed MAX_CUMULATIVE_SECONDS in 24h window
          response: {"error": "cumulative cap exceeded", "maxSecondsPerDay": 1800}

    Side effects: mutates_state, logging
    Idempotent: no
    """
    ...

async def readBody(
    c: Context,
) -> Promise<Record<string, unknown>>:
    """
    Parses JSON body from Hono context. Returns empty object if body is empty or parse fails.

    Postconditions:
      - Returns parsed JSON object if body is valid JSON
      - Returns {} if body is empty or JSON.parse throws

    Side effects: none
    Idempotent: no
    """
    ...

def readNumber(
    value: unknown,
) -> number | null:
    """
    Extracts a finite number from unknown value. Handles number and string types. Returns null for non-numeric or non-finite values.

    Postconditions:
      - Returns value if typeof value === 'number' and Number.isFinite(value)
      - Returns Number(value) if typeof value === 'string' and result is finite
      - Returns null otherwise

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['InjectKind', 'InjectState', 'CumulativeWindow', 'ActiveInject', 'AdminInjectRoutesArgs', 'isInjectedFailure', 'listActiveInjects', 'isInjectKind', 'constantTimeStringEq', 'wouldExceedCumulativeCap', 'recordCumulative', 'adminInjectRoutes', 'Error', 'HTTP 401', 'HTTP 400', 'HTTP 429', 'readBody', 'readNumber']
