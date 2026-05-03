# === Web Auth Middleware (src_web_auth_middleware) v1 ===
#  Dependencies: hono, src.domain.types, src.observability.logger, src.persistence.operators, src.persistence.sessions, src.persistence.tenant_context, src.web.auth.cookies
# Hono middleware that validates session cookies and attaches authenticated operator + tenant to the request context. Provides authentication gates (requireAuth) that return 401 for unauthenticated requests and role-based authorization gates (requireRole) that return 403 for operators outside allowed roles. Content-negotiates responses based on Accept header (JSON vs HTML redirect/page).

# Module invariants:
#   - sessionMiddleware always calls next() regardless of authentication outcome
#   - AuthContext is only set when token exists, session is valid, and operator is found
#   - requireAuth returns either AuthContext or Response, never throws
#   - requireRole returns either AuthContext or Response, never throws
#   - Content negotiation based on 'application/json' substring in Accept header
#   - Unauthenticated HTML requests redirect to /login
#   - Forbidden HTML requests return inline 403 HTML page

class AuthContext:
    """Authenticated request context containing session, operator, and tenant ID"""
    session: OperatorSession                 # required, Validated session object
    operator: Operator                       # required, Authenticated operator entity
    tenantId: string                         # required, Tenant identifier from session

class Context:
    """Hono request context (external dependency type)"""
    pass

Next = primitive  # Hono middleware next function type (external dependency type)

class Response:
    """HTTP response object (external dependency type)"""
    pass

class Operator:
    """Domain type for operator entity (external dependency type)"""
    pass

class OperatorRole(Enum):
    """Operator role enumeration (external dependency type)"""
    pass

class Tenant:
    """Domain type for tenant entity (external dependency type)"""
    pass

class OperatorSession:
    """Session object containing tenantId, operatorId, id (external dependency type)"""
    pass

async def sessionMiddleware(
    c: Context,
    next: Next,
) -> Promise<void>:
    """
    Hono middleware that reads session cookie, validates it, fetches operator, and attaches AuthContext to context variables if all lookups succeed. Always calls next() regardless of authentication status. Logs warning if session references missing operator.

    Postconditions:
      - next() is always called
      - c.get('auth') is set to AuthContext if token exists, session is valid, and operator is found
      - c.get('auth') remains unset if any authentication step fails

    Side effects: Reads session cookie from request, Validates session via persistence layer, Fetches operator by ID via persistence layer within tenant context, Logs warning if session references missing operator, Mutates context by setting 'auth' variable
    Idempotent: no
    """
    ...

def requireAuth(
    c: Context,
) -> AuthContext | Response:
    """
    Authentication gate that returns AuthContext if present, otherwise returns 401 response. Content-negotiates: JSON requests get {error: 'unauthenticated'} with 401 status, non-JSON requests get redirect to /login.

    Postconditions:
      - Returns AuthContext if c.get('auth') is truthy
      - Returns JSON response with 401 if auth absent and Accept header includes 'application/json'
      - Returns redirect to /login if auth absent and Accept header does not include 'application/json'

    Errors:
      - unauthenticated_json (Response): auth is not set and Accept header includes 'application/json'
          status: 401
          body: {"error": "unauthenticated"}
      - unauthenticated_html (Response): auth is not set and Accept header does not include 'application/json'
          status: 302
          location: /login

    Side effects: Reads Accept header from request
    Idempotent: no
    """
    ...

def requireRole(
    c: Context,
    allowed: readonly OperatorRole[],
) -> AuthContext | Response:
    """
    Role-based authorization gate that returns AuthContext if operator's role is in allowed set, otherwise returns 401 (unauthenticated) or 403 (forbidden). Content-negotiates: JSON requests get JSON error responses, HTML requests get redirect to /login on 401 or 403 HTML page on role mismatch.

    Postconditions:
      - Returns AuthContext if authenticated and operator.role is in allowed array
      - Returns 401 response (JSON or redirect) if not authenticated
      - Returns 403 response (JSON or HTML page) if authenticated but operator.role not in allowed array

    Errors:
      - unauthenticated (Response): auth context is not present
          status: 401
          description: Delegated to requireAuth - JSON or redirect
      - forbidden_json (Response): operator.role not in allowed and Accept header includes 'application/json'
          status: 403
          body: {"error": "forbidden"}
      - forbidden_html (Response): operator.role not in allowed and Accept header does not include 'application/json'
          status: 403
          body: HTML page with 'Your role does not have access to this page.'

    Side effects: Calls requireAuth which may read Accept header and generate responses, Reads Accept header to determine response format for 403
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['AuthContext', 'Context', 'Response', 'Operator', 'OperatorRole', 'Tenant', 'OperatorSession', 'sessionMiddleware', 'requireAuth', 'requireRole']
