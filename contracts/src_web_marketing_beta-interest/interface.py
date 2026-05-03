# === Beta Interest Form Handler (src_web_marketing_beta-interest) v1 ===
#  Dependencies: hono, ../../domain/types.js, ../../observability/logger.js, ../../persistence/beta-interest.js, ../../persistence/conversations.js, ../../persistence/customer-emails.js, ../../persistence/messages.js
# HTTP endpoint for capturing beta-interest form submissions from the marketing site. Stores leads durably in beta_interest table and optionally synthesizes inbound emails in a founder's tenant for dogfooding the receptionist workflow. Implements in-memory rate limiting (5 submissions/hour per IP) and redirects to a thank-you page on success.

# Module invariants:
#   - Rate limit: 5 submissions per IP per hour (RATE_LIMIT_MAX_PER_WINDOW = 5, RATE_LIMIT_WINDOW_MS = 3600000)
#   - Rate limit state is in-memory and resets on process restart
#   - Notes field max length: 5000 characters
#   - Email max length: 320 characters
#   - Email regex pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/
#   - Beta interest records are always persisted before optional email ingestion
#   - Email ingestion failures are logged but do not fail the submission
#   - External thread vendor is always 'beta-interest' for synthesized emails
#   - External thread ID equals submitter email address
#   - Success redirects use 303 status code
#   - Thank-you URLs: localhost:4321 (dev), reeve-www.fly.dev (staging), reeve.tools (prod)

class RateLimitEntry:
    """In-memory state for tracking per-IP submission counts within a time window"""
    windowStart: number                      # required, Timestamp (ms) when the current rate-limit window began
    count: number                            # required, Number of submissions in the current window

class BetaInterestRoutesArgs:
    """Configuration for the beta-interest router"""
    betaTenantId: string = None              # optional, Optional tenant ID where beta interest submissions should be synthesized as inbound emails

class IngestArgs:
    """Parameters for synthesizing a beta-interest submission as an inbound email"""
    tenantId: TenantId                       # required, Target tenant for the synthesized email
    submitter: string                        # required, Email address of the submitter
    businessName: string                     # required, Business name from the form
    vertical: string | null                  # required, Business vertical (optional)
    notes: string | null                     # required, Additional notes from submitter (optional)
    interestId: string                       # required, ID of the beta_interest record that was persisted

class FormData:
    """Parsed form body from the HTTP request"""
    email: string = None                     # optional
    business_name: string = None             # optional
    vertical: string = None                  # optional
    notes: string = None                     # optional
    source: string = None                    # optional

def checkRateLimit(
    ip: string,
) -> boolean:
    """
    Checks if an IP address has exceeded the rate limit (5 submissions per hour). Mutates in-memory rate-limit state.

    Preconditions:
      - ip is a non-empty string

    Postconditions:
      - Returns true if submission is allowed
      - Returns false if rate limit exceeded
      - Updates in-memory rateLimit Map with new count or new window

    Side effects: Mutates global rateLimit Map
    Idempotent: no
    """
    ...

def betaInterestRoutes(
    args: BetaInterestRoutesArgs = {},
) -> Hono:
    """
    Creates a Hono router with POST /beta-interest endpoint. Validates form data, persists to database, optionally synthesizes inbound email, and redirects to thank-you page.

    Postconditions:
      - Returns a Hono app instance with /beta-interest POST route registered

    Side effects: none
    Idempotent: yes
    """
    ...

async def POST /beta-interest (route handler)(
    c: Context,
) -> Response:
    """
    Handles beta-interest form submissions. Rate-limits by IP, validates fields, persists to beta_interest table, optionally synthesizes as inbound email, logs, and redirects.

    Preconditions:
      - Request body is form-encoded
      - IP address has not exceeded rate limit

    Postconditions:
      - On success: returns 303 redirect to thank-you page
      - On rate limit: returns 429 HTML error page
      - On parse error: returns 400 HTML error page
      - On validation error: returns 422 HTML error page
      - On persistence error: returns 500 HTML error page
      - Lead is always persisted to beta_interest table before any optional steps
      - Logs submission with redacted email

    Errors:
      - rate_limit_exceeded (HTTP 429): IP has submitted >= 5 times in the last hour
          message: Too many submissions from this address. Try again in an hour.
      - form_parse_error (HTTP 400): Request body cannot be parsed as form data
          message: Could not parse the form submission.
      - validation_error (HTTP 422): email missing, email malformed, business_name missing, or notes > 5000 chars
          message: Joined validation error messages
      - persistence_error (HTTP 500): appendBetaInterest throws exception
          message: Something went wrong on our end. Try again, or email hello@reeve.tools.

    Side effects: Writes to beta_interest table via appendBetaInterest, May write to conversations, customer_emails, and messages tables via ingestAsInboundEmail, Logs at info/warn/error levels, Mutates rate-limit state
    Idempotent: no
    """
    ...

async def ingestAsInboundEmail(
    args: IngestArgs,
) -> Promise<void>:
    """
    Synthesizes a beta-interest submission as an inbound email in a tenant. Creates or finds customer and conversation, inserts message, and updates beta_interest record with message ID.

    Preconditions:
      - args.tenantId is a valid TenantId
      - args.submitter is a non-empty string
      - args.businessName is a non-empty string
      - args.interestId is a valid beta_interest record ID

    Postconditions:
      - Customer record exists for submitter email in tenant
      - Conversation exists with externalThreadVendor='beta-interest' and externalThreadId=submitter email
      - Inbound email message inserted with formatted subject and body
      - beta_interest.ingested_message_id updated if insertion succeeds

    Errors:
      - database_error (Exception): Any persistence function throws
          propagates: true

    Side effects: Writes to customer_emails table, Writes to conversations table, Writes to messages table, Updates beta_interest table
    Idempotent: no
    """
    ...

def readIp(
    c: Context,
) -> string:
    """
    Extracts client IP address from request headers (x-forwarded-for or x-real-ip). Returns 'unknown' if neither header is present.

    Postconditions:
      - Returns first IP from x-forwarded-for if present
      - Otherwise returns x-real-ip if present
      - Otherwise returns 'unknown'

    Side effects: none
    Idempotent: yes
    """
    ...

def readField(
    form: Awaited<ReturnType<Context['req']['parseBody']>>,
    name: string,
) -> string | null:
    """
    Extracts a trimmed string field from parsed form data. Returns null if field is missing, not a string, or whitespace-only.

    Postconditions:
      - Returns trimmed string if field is a non-empty string
      - Returns null if field is missing, not a string, or whitespace-only

    Side effects: none
    Idempotent: yes
    """
    ...

def isPlausibleEmail(
    s: string,
) -> boolean:
    """
    Validates email format using regex pattern and length check (<= 320 chars).

    Postconditions:
      - Returns true if s matches /^[^\s@]+@[^\s@]+\.[^\s@]+$/ and length <= 320
      - Returns false otherwise

    Side effects: none
    Idempotent: yes
    """
    ...

def redactEmail(
    s: string,
) -> string:
    """
    Redacts email address for logging by showing only first character and domain. Returns '<redacted>' if no @ found.

    Postconditions:
      - Returns '<redacted>' if @ is not found or is at position 0
      - Returns first char + '***@' + domain otherwise

    Side effects: none
    Idempotent: yes
    """
    ...

def thanksUrl(
    source: string | null,
) -> string:
    """
    Determines thank-you page URL based on source field. Returns local/staging/prod URL depending on source content.

    Postconditions:
      - Returns THANKS_URL_LOCAL if source contains 'localhost'
      - Returns THANKS_URL_STAGING if source contains 'reeve-www.fly.dev'
      - Returns THANKS_URL_PROD otherwise

    Side effects: none
    Idempotent: yes
    """
    ...

def errorPage(
    c: Context,
    message: string,
    status: number,
) -> Response:
    """
    Generates minimal HTML error page with escaped message and specified HTTP status.

    Postconditions:
      - Returns HTML response with status code
      - Message is HTML-escaped to prevent XSS
      - Includes link back to form and contact email

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['RateLimitEntry', 'BetaInterestRoutesArgs', 'IngestArgs', 'FormData', 'checkRateLimit', 'betaInterestRoutes', 'POST /beta-interest (route handler)', 'HTTP 429', 'HTTP 400', 'HTTP 422', 'HTTP 500', 'ingestAsInboundEmail', 'readIp', 'readField', 'isPlausibleEmail', 'redactEmail', 'thanksUrl', 'errorPage']
