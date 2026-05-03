# === Sentry Observability Integration (src_observability_sentry) v1 ===
#  Dependencies: @sentry/node, src.config.env, src.observability.logger, src.observability.pii-scrub
# Provides Sentry error tracking integration with comprehensive PII scrubbing. Initializes Sentry SDK with privacy-first configuration (sendDefaultPii: false, includeLocalVariables: false, tracesSampleRate: 0) when SENTRY_REEVE_DSN is present. All error events and breadcrumbs pass through scrubObject/redactPiiInString to remove sensitive data from extra, contexts, tags, user, request headers/cookies/body, exception messages, stack frame variables, and breadcrumb data before transmission.

# Module invariants:
#   - initialized flag starts false and can only transition to true (never back to false)
#   - Sentry.init is called at most once per process lifetime (guarded by initialized flag)
#   - tracesSampleRate is always 0 (performance monitoring disabled)
#   - sendDefaultPii is always false
#   - includeLocalVariables is always false
#   - All outbound Sentry events pass through scrubEvent before transmission
#   - All breadcrumbs pass through scrubBreadcrumb before attachment
#   - When SENTRY_REEVE_DSN is absent, all Sentry operations are no-ops
#   - PII scrubbing uses shared PII_FIELD_NAMES_SET from pii-fields.ts (same as logger redaction)

class Env:
    """Environment configuration object containing Sentry DSN and environment name"""
    SENTRY_REEVE_DSN: string | undefined = None # optional, Sentry DSN URL; when absent, Sentry remains disabled
    NODE_ENV: string                         # required, Node environment (e.g., development, production)

class SentryErrorEvent:
    """Sentry ErrorEvent structure with multiple PII carrier fields"""
    extra: Record<string, unknown> = None    # optional
    contexts: Record<string, unknown> = None # optional
    tags: Record<string, unknown> = None     # optional
    user: Record<string, unknown> = None     # optional
    request: SentryRequest = None            # optional
    exception: SentryException = None        # optional
    breadcrumbs: list[SentryBreadcrumb] = None # optional

class SentryRequest:
    """HTTP request metadata attached to Sentry events"""
    data: unknown = None                     # optional, HTTP request body
    headers: Record<string, string> = None   # optional
    cookies: Record<string, string> = None   # optional
    query_string: string = None              # optional

class SentryException:
    """Exception data with values array containing stack traces"""
    values: list[ExceptionValue] = None      # optional

class ExceptionValue:
    """Individual exception with message and stack trace"""
    value: string = None                     # optional, Exception message that may contain PII (e.g., Postgres constraint errors)
    stacktrace: StackTrace = None            # optional

class StackTrace:
    """Stack trace with frames containing local variables"""
    frames: list[StackFrame] = None          # optional

class StackFrame:
    """Individual stack frame with local variables"""
    vars: Record<string, unknown> = None     # optional, Local variables (should be empty due to includeLocalVariables: false)

class SentryBreadcrumb:
    """Breadcrumb event with potentially leaky data and message fields"""
    data: Record<string, unknown> = None     # optional, Arbitrary data (contains URLs, request bodies, etc.)
    message: string = None                   # optional, Breadcrumb message (may contain logged PII)

def initSentry(
    env: Env,
) -> void:
    """
    Initializes the Sentry SDK with privacy-first configuration. Only runs once (idempotent via module-level initialized flag) and only when SENTRY_REEVE_DSN is present in env. Sets tracesSampleRate to 0 (no performance monitoring), sendDefaultPii to false, includeLocalVariables to false, and registers scrubEvent/scrubBreadcrumb hooks for PII redaction. Logs initialization to logger on success.

    Preconditions:
      - env must be a valid Env object

    Postconditions:
      - If initialized flag is true, function returns early with no effect
      - If env.SENTRY_REEVE_DSN is absent/falsy, function returns early with no effect
      - If both conditions pass, Sentry.init is called with DSN, environment, release, and privacy settings
      - initialized flag is set to true
      - logger.info is called with env.NODE_ENV and 'sentry initialized' message

    Side effects: Mutates module-level initialized flag, Calls Sentry.init which establishes network connection to Sentry, Calls logger.info for audit logging
    Idempotent: yes
    """
    ...

def captureException(
    err: unknown,
    context: Record<string, unknown> = None,
) -> void:
    """
    Captures an exception to Sentry with optional context data. No-op if Sentry is not initialized. If context is provided, scrubs it through scrubObject before attaching as extra data to the Sentry event.

    Postconditions:
      - If initialized is false, function returns early with no effect
      - If initialized is true and context is absent, calls Sentry.captureException(err)
      - If initialized is true and context is present, scrubs context via scrubObject and calls Sentry.captureException(err, { extra: scrubbed })

    Side effects: Calls Sentry.captureException which transmits error data to Sentry service
    Idempotent: no
    """
    ...

def scrubEvent(
    event: SentryErrorEvent,
) -> SentryErrorEvent:
    """
    beforeSend hook that walks all Sentry ErrorEvent structured data carriers (extra, contexts, tags, user, request.data/headers/cookies/query_string, exception.values[].value, exception.values[].stacktrace.frames[].vars, breadcrumbs[].data/message) and scrubs PII. Mutates event in-place per Sentry SDK contract. String exception values pass through redactPiiInString; all other carriers use scrubObject. Breadcrumb data/message fields are set to undefined.

    Postconditions:
      - event.extra is scrubbed via scrubObject if present
      - event.contexts is scrubbed via scrubObject if present
      - event.tags is scrubbed via scrubObject if present
      - event.user is scrubbed via scrubObject if present
      - event.request.data is scrubbed via scrubObject if present
      - event.request.headers is scrubbed via scrubObject if present
      - event.request.cookies is scrubbed via scrubObject if present
      - event.request.query_string is scrubbed via scrubObject if present
      - event.exception.values[].value is redacted via redactPiiInString if it is a string
      - event.exception.values[].stacktrace.frames[].vars is scrubbed via scrubObject if present
      - event.breadcrumbs[].data is set to undefined for all breadcrumbs
      - event.breadcrumbs[].message is set to undefined for all breadcrumbs
      - Returns the mutated event object

    Side effects: Mutates event object in-place (all nested fields)
    Idempotent: yes
    """
    ...

def scrubBreadcrumb(
    breadcrumb: SentryBreadcrumb,
) -> SentryBreadcrumb | null:
    """
    beforeBreadcrumb hook that removes data and message fields from breadcrumbs to prevent leaking PII through URLs (presigned R2 URLs, OAuth callbacks), logged messages, and request bodies. Sets data and message to undefined via loose type cast to avoid TypeScript exactOptionalPropertyTypes issues.

    Postconditions:
      - breadcrumb.data is set to undefined
      - breadcrumb.message is set to undefined
      - Returns the mutated breadcrumb object (category and timestamp remain intact)

    Side effects: Mutates breadcrumb object in-place
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['Env', 'SentryErrorEvent', 'SentryRequest', 'SentryException', 'ExceptionValue', 'StackTrace', 'StackFrame', 'SentryBreadcrumb', 'initSentry', 'captureException', 'scrubEvent', 'scrubBreadcrumb']
