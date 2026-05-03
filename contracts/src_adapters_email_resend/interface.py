# === Resend Email Adapter (src_adapters_email_resend) v1 ===
#  Dependencies: resend, ./interface.js
# Email adapter that sends messages via the Resend HTTP API. Used in staging and production environments. Supports configurable default 'from' address with per-message override capability.

# Module invariants:
#   - defaultFrom is immutable after construction
#   - client is immutable after construction
#   - All send operations use either msg.from or defaultFrom (never null/undefined)

class ResendEmailSenderConfig:
    """Configuration for the Resend email sender, containing API credentials and default sender address"""
    apiKey: string                           # required, Resend API key for authentication
    defaultFrom: string                      # required, Default sender email address, e.g. 'Reeve <hello@reeve.tools>'

class ResendEmailSender:
    """Email sender implementation using Resend API. Implements EmailSender interface."""
    client: Resend                           # required, Resend API client instance
    defaultFrom: string                      # required, Default from address configured at construction

class EmailMessage:
    """Email message structure (imported from interface)"""
    from: string | undefined = None          # optional, Optional sender override; falls back to defaultFrom if not provided
    to: string | string[]                    # required, Recipient email address(es)
    subject: string                          # required, Email subject line
    text: string                             # required, Plain text email body
    html: string | undefined = None          # optional, Optional HTML email body

def ResendEmailSender.constructor(
    config: ResendEmailSenderConfig,
) -> ResendEmailSender:
    """
    Initializes the Resend email sender with API credentials and default sender address. Creates a Resend client instance.

    Preconditions:
      - config.apiKey must be a valid string
      - config.defaultFrom must be a valid email address string

    Postconditions:
      - this.client is initialized with the provided API key
      - this.defaultFrom is set to config.defaultFrom

    Side effects: Instantiates a Resend client
    Idempotent: no
    """
    ...

async def ResendEmailSender.send(
    msg: EmailMessage,
) -> Promise<void>:
    """
    Sends an email message via the Resend API. Uses msg.from if provided, otherwise falls back to defaultFrom. Includes HTML body only if provided in the message.

    Preconditions:
      - msg.to must be a valid email address or array of addresses
      - msg.subject must be a non-empty string
      - msg.text must be provided
      - this.client must be initialized with valid API credentials

    Postconditions:
      - Email is queued/sent via Resend API on success
      - No return value on success (void promise resolves)

    Errors:
      - resend_api_error (Error): Resend API returns an error response
          message: resend send failed: ${error.message ?? 'unknown error'}

    Side effects: Makes HTTP API call to Resend service, Sends email to external recipients
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['ResendEmailSenderConfig', 'ResendEmailSender', 'EmailMessage', 'Error']
