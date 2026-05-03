# === Gmail Outbound Email Sender (src_adapters_email_gmail-outbound) v1 ===
#  Dependencies: ../../domain/types, ../../signet/interface, ../../signet/token-refresh, ../oauth/interface, ./tenant-sender-interface, Buffer, fetch
# Gmail outbound sender adapter that authenticates as the operator's Gmail account using stored OAuth tokens. Sends emails via Gmail API where the message appears as sent by the authenticated operator. Omits the From header—Gmail fills it in with the authenticated user's primary address.

# Module invariants:
#   - GMAIL_API constant is 'https://gmail.googleapis.com/gmail/v1'
#   - vendor field is always 'google'
#   - From header is never included in RFC 5322 messages—Gmail fills it in
#   - Content-Type is always 'text/plain; charset=utf-8' (text-only, no HTML)
#   - MIME-Version is always '1.0'
#   - Content-Transfer-Encoding is always '7bit'
#   - Messages are base64url encoded before sending to Gmail API

class GmailOutboundConfig:
    """Configuration for Gmail outbound sender with OAuth provider and token client"""
    signet: SignetClient                     # required, Client for token management and signing
    googleOauthProvider: OauthProvider       # required, Google OAuth provider for authentication
    fetchImpl: typeof fetch = None           # optional, Optional fetch implementation for testing

class SendResponse:
    """Response from Gmail API messages.send endpoint"""
    id: string                               # required, Gmail message ID
    threadId: string                         # required, Gmail thread ID

class GmailTenantSender:
    """Gmail implementation of TenantEmailSender that sends emails via Gmail API"""
    vendor: string                           # required, Fixed value 'google' identifying the vendor
    config: GmailOutboundConfig              # required, Configuration containing OAuth and signet clients
    fetchImpl: typeof fetch                  # required, Fetch implementation resolved from config or global

class TenantOutboundEmail:
    """Email message to send (imported type)"""
    to: string                               # required, Recipient email address
    subject: string                          # required, Email subject line
    bodyText: string                         # required, Plain text email body
    cc: string[] = None                      # optional, CC recipients
    inReplyToMessageId: string = None        # optional, Message ID being replied to
    externalThreadId: string = None          # optional, Gmail thread ID to append to

class TenantOutboundResult:
    """Result of sending an email (imported type)"""
    externalId: string                       # required, Gmail message ID
    externalThreadId: string                 # required, Gmail thread ID

def buildRfc5322(
    msg: TenantOutboundEmail,
) -> string:
    """
    Builds an RFC 5322 email message from a TenantOutboundEmail. Creates a text-only message with minimal headers (To, Subject, optional CC and In-Reply-To). Omits From header—Gmail fills it in with the authenticated account.

    Preconditions:
      - msg.to must be present
      - msg.subject must be present
      - msg.bodyText must be present

    Postconditions:
      - Returns valid RFC 5322 formatted message string
      - Lines are joined with CRLF (\r\n)
      - Subject header is encoded if non-ASCII
      - Message ID is wrapped in angle brackets if inReplyToMessageId is present
      - CC header is included only if msg.cc has length > 0
      - In-Reply-To and References headers added if inReplyToMessageId is present

    Side effects: none
    Idempotent: no
    """
    ...

def wrapMessageId(
    id: string,
) -> string:
    """
    Wraps a message ID with angle brackets if it isn't already wrapped. Returns the ID unchanged if it already starts with '<' and ends with '>'.

    Postconditions:
      - Returns a string that starts with '<' and ends with '>'
      - If input already has angle brackets, returns input unchanged
      - Otherwise wraps input with <>

    Side effects: none
    Idempotent: no
    """
    ...

def encodeHeader(
    value: string,
) -> string:
    """
    Encodes a Subject header in MIME base64 form (RFC 2047) if it contains non-ASCII characters. Returns value unchanged if it contains only ASCII printable characters (space through tilde).

    Postconditions:
      - Returns input unchanged if value matches /^[ -~]*$/ (ASCII printable)
      - Returns =?utf-8?B?<base64>?= encoded form if value contains non-ASCII
      - Base64 encoding uses UTF-8 source encoding

    Side effects: none
    Idempotent: no
    """
    ...

def GmailTenantSender.constructor(
    config: GmailOutboundConfig,
) -> GmailTenantSender:
    """
    Constructs a GmailTenantSender with the provided configuration. Sets vendor to 'google' and resolves fetchImpl from config or global fetch.

    Preconditions:
      - config.signet must be present
      - config.googleOauthProvider must be present

    Postconditions:
      - this.vendor is set to 'google'
      - this.fetchImpl is set to config.fetchImpl or global fetch
      - this.config is stored

    Side effects: none
    Idempotent: no
    """
    ...

async def GmailTenantSender.send(
    args: { tenantId: TenantId; message: TenantOutboundEmail },
) -> Promise<TenantOutboundResult>:
    """
    Sends an email via Gmail API using OAuth-authenticated tenant credentials. Retrieves a fresh access token, builds RFC 5322 message, encodes as base64url, and POSTs to Gmail messages.send endpoint. Returns Gmail message ID and thread ID.

    Preconditions:
      - args.tenantId must be valid
      - args.message must have to, subject, bodyText
      - Tenant must have valid OAuth tokens in signet

    Postconditions:
      - Returns { externalId: <gmail message id>, externalThreadId: <gmail thread id> }
      - Email is sent via Gmail API
      - If message.externalThreadId is present, email is added to that thread

    Errors:
      - GmailApiError (Error): Gmail API returns non-OK status
          message: gmail messages.send failed: <status> <response text>
      - TokenRefreshError (Error): ensureFreshAccessToken fails to get valid token

    Side effects: Calls ensureFreshAccessToken to refresh OAuth token if needed, Makes HTTP POST to https://gmail.googleapis.com/gmail/v1/users/me/messages/send, Sends email from authenticated user's Gmail account
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['GmailOutboundConfig', 'SendResponse', 'GmailTenantSender', 'TenantOutboundEmail', 'TenantOutboundResult', 'buildRfc5322', 'wrapMessageId', 'encodeHeader', 'Error']
