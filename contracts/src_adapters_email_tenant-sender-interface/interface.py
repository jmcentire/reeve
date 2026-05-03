# === Tenant Email Sender Interface (src_adapters_email_tenant-sender-interface) v1 ===
#  Dependencies: ../../domain/types
# Tenant-scoped outbound email interface. Defines contracts for sending email on behalf of operators using their connected Gmail account and stored OAuth tokens. Distinct from system-level email (Resend) used for magic links and platform notifications from hello@reeve.tools. Supports email threading via RFC 5322 Message-ID and Gmail-specific thread IDs.

# Module invariants:
#   - All tenant email sending uses OAuth tokens stored for the tenant, never system credentials
#   - Emails are sent from the tenant's connected Gmail account, not from hello@reeve.tools
#   - vendor field identifies the email provider implementation (e.g., 'gmail')
#   - All fields in TenantOutboundEmail and TenantOutboundResult are immutable (readonly)
#   - Message threading is optional but when provided must use vendor-compatible identifiers

class TenantOutboundEmail:
    """Outbound email message data structure for tenant-scoped sending"""
    to: string                               # required, Primary recipient email address
    cc: list[string] = None                  # optional, Optional carbon copy recipients
    subject: string                          # required, Email subject line
    bodyText: string                         # required, Plain text email body
    inReplyToMessageId: string = None        # optional, RFC 5322 Message-ID to thread reply into existing conversation. Angle brackets optional; wrapped during serialization
    externalThreadId: string = None          # optional, Vendor-specific Gmail thread ID to keep reply in same Gmail thread

class TenantOutboundResult:
    """Result data from successfully sending a tenant email"""
    externalId: string                       # required, Vendor's message identifier (e.g., Gmail message ID)
    externalThreadId: string                 # required, Vendor's thread identifier

class TenantEmailSender:
    """Interface contract for tenant email sending implementations"""
    vendor: string                           # required, Email vendor identifier (e.g., 'gmail')

TenantId = primitive  # Tenant identifier type from domain layer

class SendArgs:
    """Arguments structure for the send method"""
    tenantId: TenantId                       # required, Identifier of the tenant sending the email
    message: TenantOutboundEmail             # required, Email message to send

async def send(
    tenantId: TenantId,
    message: TenantOutboundEmail,
) -> Promise<TenantOutboundResult>:
    """
    Send an outbound email on behalf of a tenant using their connected OAuth account. Uses tenant's stored OAuth tokens to authenticate with the vendor (Gmail) and send from their email address.

    Preconditions:
      - tenantId must correspond to an existing tenant with valid OAuth tokens
      - message.to must be a valid email address
      - message.subject must be non-empty
      - message.bodyText must be non-empty
      - If message.inReplyToMessageId is provided, it should reference a valid RFC 5322 Message-ID
      - If message.externalThreadId is provided, it should reference a valid Gmail thread ID

    Postconditions:
      - Email is sent via vendor API using tenant's OAuth credentials
      - Returns vendor-assigned message ID and thread ID
      - If inReplyToMessageId or externalThreadId provided, email is threaded appropriately

    Errors:
      - OAuth token invalid or expired (AuthenticationError): Tenant's stored OAuth tokens are invalid, expired, or revoked
      - Invalid recipient (ValidationError): message.to contains an invalid email address format
      - Vendor API failure (NetworkError): Gmail API returns error response (rate limit, service unavailable, etc.)
      - Invalid thread reference (ValidationError): inReplyToMessageId or externalThreadId references non-existent or inaccessible thread
      - Tenant not found (NotFoundError): tenantId does not correspond to an existing tenant

    Side effects: network_call, mutates_state
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['TenantOutboundEmail', 'TenantOutboundResult', 'TenantEmailSender', 'SendArgs', 'send', 'AuthenticationError', 'ValidationError', 'NetworkError', 'NotFoundError']
