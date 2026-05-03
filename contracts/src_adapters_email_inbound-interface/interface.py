# === Inbound Email Interface (src_adapters_email_inbound-interface) v1 ===
#  Dependencies: ../../domain/types
# Tenant-scoped inbound email fetcher interface for polling email messages from vendor APIs (Gmail, IMAP, etc.). Defines contracts for fetching messages using opaque cursors for pagination. Implementations read tenant credentials from Signet vault. Designed for polling in v0 with future push-based support (Gmail Pub/Sub, IMAP IDLE) possible under the same interface.

# Module invariants:
#   - Cursor opacity: callers must pass cursor values unchanged; internal structure is vendor-specific
#   - Tenant isolation: each fetch is scoped to exactly one tenant via tenantId
#   - Credentials are always retrieved from Signet vault, never passed directly
#   - Messages are read-only; fetching does not modify message state in vendor systems (unless vendor API requires acknowledgment)
#   - bootstrapSince is a backstop for first-time polls or cursor loss; behavior is vendor-specific

class InboundEmailMessage:
    """A single inbound email message fetched from a vendor API, with vendor-neutral fields plus raw vendor data for round-tripping"""
    externalId: string                       # required, Vendor's unique message identifier (e.g., Gmail message id)
    externalThreadId: string                 # required, Vendor's thread identifier for grouping related messages
    from: string                             # required, RFC 5322 formatted address (e.g., 'Bob <bob@example.com>')
    fromAddress: string                      # required, Bare email address (e.g., bob@example.com), suitable for citext-comparable lookups
    to: list[string]                         # required, List of recipient addresses
    subject: string                          # required, Email subject line
    bodyText: string | null                  # required, Plain text body, null if not available
    bodyHtml: string | null                  # required, HTML body, null if not available
    receivedAt: Date                         # required, Timestamp when the message was received by the vendor
    inReplyToExternalId: string | null       # required, External ID of the message this is replying to, null if not a reply
    raw: Record<string, unknown>             # required, Vendor-specific metadata for round-tripping (e.g., Gmail historyId)

class FetchInboundArgs:
    """Arguments for fetching inbound messages. Supports pagination via opaque cursor and bootstrap filtering."""
    tenantId: TenantId                       # required, Tenant identifier for scoping the fetch
    cursor: string | null = None             # optional, Opaque cursor from previous fetch; null/undefined on first call
    bootstrapSince: Date = None              # optional, Backstop date: don't ingest messages older than this. Used on first poll or when cursor is lost.
    limit: number = None                     # optional, Soft cap on number of messages returned in one fetch

class FetchInboundResult:
    """Result of fetching inbound messages, including messages, pagination cursor, and hasMore flag"""
    messages: list[InboundEmailMessage]      # required, Array of fetched email messages
    nextCursor: string                       # required, Opaque cursor to pass on the next fetch (vendor-specific: history id, timestamp, etc.)
    hasMore: boolean                         # required, True if more messages exist beyond the limit; caller may re-poll immediately

class InboundEmailFetcher:
    """Interface contract for vendor-specific inbound email fetcher implementations"""
    vendor: string                           # required, Vendor identifier string (e.g., 'gmail', 'imap')

TenantId = primitive  # Tenant identifier type imported from domain types

async def fetch(
    args: FetchInboundArgs,
) -> Promise<FetchInboundResult>:
    """
    Fetches inbound email messages for a tenant from the vendor API. Uses opaque cursor for pagination. Returns messages, next cursor, and hasMore flag. Implementations retrieve tenant credentials from Signet vault.

    Preconditions:
      - args.tenantId must be a valid TenantId
      - If cursor is provided, it must be a valid cursor previously returned by this fetcher
      - If bootstrapSince is provided, it must be a valid Date
      - If limit is provided, it must be a positive number

    Postconditions:
      - Returns FetchInboundResult with messages array (may be empty)
      - nextCursor is always a non-empty string suitable for the next fetch
      - hasMore accurately reflects whether more messages exist beyond the returned set
      - Messages are ordered consistently (vendor-specific, typically by receivedAt)

    Errors:
      - InvalidCredentials (AuthenticationError): Tenant credentials are missing or invalid in Signet vault
      - InvalidCursor (ValidationError): Provided cursor is malformed or expired
      - VendorAPIError (ExternalServiceError): Vendor API returns an error (rate limit, service unavailable, etc.)
      - NetworkError (NetworkError): Network failure communicating with vendor API

    Side effects: Reads tenant credentials from Signet vault, Makes network calls to vendor email API (Gmail, IMAP, etc.), May update internal cursor state in vendor API
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['InboundEmailMessage', 'FetchInboundArgs', 'FetchInboundResult', 'InboundEmailFetcher', 'fetch', 'AuthenticationError', 'ValidationError', 'ExternalServiceError', 'NetworkError']
