# === Request Log Middleware (src_web_middleware_request-log) v1 ===
#  Dependencies: node:crypto, hono, ../../observability/logger.js
# Per-request structured logging middleware for Hono web framework. Captures HTTP method, path, status, latency, correlation ID, and tenant ID for stdout-JSON pipeline consumption by Fly/BetterStack/Sentry. Manages correlation ID lifecycle (validates inbound x-correlation-id header or generates UUIDv4), sets response header, and emits structured logs at appropriate levels (error for 5xx, warn for 4xx, info otherwise). Resolves tenant ID from auth context or path parameters.

# Module invariants:
#   - CORRELATION_HEADER = 'x-correlation-id' (constant header name)
#   - MAX_CORRELATION_ID_LENGTH = 128 (security constraint on inbound correlation IDs)
#   - SAFE_CORRELATION_ID = /^[A-Za-z0-9._-]+$/ (allowed charset for correlation IDs)
#   - Correlation ID is always set on context and response header for every request
#   - Latency measurement uses process.hrtime.bigint() for nanosecond precision
#   - Status code is forced to 500 in logs when handler threw, even if response status is still default 200
#   - Tenant ID resolution priority: auth.tenantId > path param 'tenantId' > undefined

class ContextVariableMap:
    """Hono context variable map extension that adds correlationId to request context"""
    correlationId: string = None             # optional, UUID or validated correlation identifier for request tracing

class Context:
    """Hono HTTP context object (external dependency)"""
    pass

Next = primitive  # Hono middleware next function type (external dependency)

def acceptableCorrelationId(
    value: string | undefined = None,
) -> string | null:
    """
    Validates inbound correlation ID against security constraints (length max 128, alphanumeric plus ._- only) to prevent log injection attacks, bloated log lines, and log-shipping cost abuse. Returns validated ID or null if invalid.

    Postconditions:
      - Returns null if value is undefined, empty, exceeds 128 chars, or contains non-[A-Za-z0-9._-] characters
      - Returns the original value if it passes all validation checks

    Side effects: none
    Idempotent: yes
    """
    ...

async def requestLogMiddleware(
    c: Context,
    next: Next,
) -> Promise<void>:
    """
    Hono middleware that wraps request handlers to emit structured logs with correlation ID, method, path, status, latency, and tenant ID. Validates or generates correlation ID, sets response header, measures request latency via hrtime, catches and re-throws handler errors after logging, and emits final log at appropriate level based on status/error state.

    Preconditions:
      - Context c must have req.header() method to read headers
      - Context c must have set() and header() methods for storing correlation ID
      - Next function must be callable and may throw errors

    Postconditions:
      - c.set('correlationId', <validated or generated UUID>) is always called
      - Response header x-correlation-id is set to correlation ID
      - Structured log is emitted with correlation_id, method, path, status, latency_ms fields
      - Log includes tenant_id if resolveTenantId returns a value
      - Log level is error if status >= 500 or handler threw, warn if status >= 400, info otherwise
      - Handler errors are re-thrown after logging
      - Latency is measured in milliseconds rounded to 2 decimal places

    Errors:
      - handler_error (any): When next() throws any error
          behavior: Logs error with correlation_id/method/path/err fields, then re-throws original error

    Side effects: Mutates context by setting correlationId variable and x-correlation-id response header, Emits structured logs to logger at info/warn/error levels, Calls randomUUID() if correlation ID validation fails, Calls process.hrtime.bigint() to measure latency
    Idempotent: no
    """
    ...

def resolveTenantId(
    c: Context,
) -> string | undefined:
    """
    Best-effort tenant ID resolution from context. Checks auth context populated by sessionMiddleware first, then falls back to :tenantId path parameter, or returns undefined for anonymous routes.

    Postconditions:
      - Returns auth.tenantId if c.get('auth')?.tenantId exists
      - Returns c.req.param('tenantId') if auth context has no tenantId but path param exists
      - Returns undefined if neither auth context nor path parameter provide tenant ID

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['ContextVariableMap', 'Context', 'acceptableCorrelationId', 'requestLogMiddleware', 'any', 'resolveTenantId']
