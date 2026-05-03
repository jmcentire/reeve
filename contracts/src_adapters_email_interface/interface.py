# === Email Adapter Interface (src_adapters_email_interface) v1 ===
# TypeScript interface definitions for email sending adapter. Provides EmailMessage structure and EmailSender contract consumed by auth flows (magic-link delivery) and operator-facing email surfaces (morning-summary digest). Implementations include resend.ts (production) and memory.ts (tests).

# Module invariants:
#   - EmailMessage fields 'to', 'subject', and 'text' are always required
#   - EmailMessage is readonly; fields cannot be mutated after construction
#   - EmailSender.send always returns Promise<void>; success/failure communicated via promise resolution/rejection

class EmailMessage:
    """Readonly message structure for outbound email. Consumed by EmailSender implementations."""
    to: string                               # required, Recipient email address
    from: string = None                      # optional, Sender email address; defaults to a configured sender if omitted
    subject: string                          # required, Email subject line
    text: string                             # required, Plain-text email body
    html: string = None                      # optional, Optional HTML email body

class EmailSender:
    """Interface for email delivery implementations. Consumed by auth flows and operator email surfaces."""
    pass

async def send(
    msg: EmailMessage,
) -> Promise<void>:
    """
    Sends an email message asynchronously. Implementations must handle delivery via configured provider (e.g., Resend for production, in-memory for tests).

    Preconditions:
      - msg.to must be a valid email address
      - msg.subject must be non-empty
      - msg.text must be non-empty

    Postconditions:
      - Email is queued or sent to the recipient
      - No return value on success

    Errors:
      - InvalidRecipient (ValidationError): msg.to is malformed or invalid
      - DeliveryFailure (NetworkError): Email service provider returns error or network failure
      - ConfigurationError (ConfigError): Email sender configuration is missing or invalid (e.g., missing from address when not provided in msg)

    Side effects: Network call to email service provider, Email delivery to external recipient
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['EmailMessage', 'EmailSender', 'send', 'ValidationError', 'NetworkError', 'ConfigError']
