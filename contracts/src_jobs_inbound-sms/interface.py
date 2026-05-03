# === Inbound SMS Orchestrator (src_jobs_inbound-sms) v1 ===
#  Dependencies: src.adapters.telephony.interface, src.compliance.tcpa, src.domain.types, src.observability.logger, src.persistence.conversations, src.persistence.customer-phones, src.persistence.messages
# Orchestrates processing of inbound SMS messages from telephony vendors. Finds or creates customers and conversations, persists messages idempotently, and handles TCPA compliance keywords (STOP/START). Does not run receptionist agents; simply records the message for downstream processing.

# Module invariants:
#   - SMS conversations are uniquely keyed by (vendor, customer-phone) tuple
#   - Multiple phones for same customer create separate conversations (merge handled out-of-band)
#   - Messages are deduplicated on (vendor, external_id) - insertInboundSms returns null for duplicates
#   - STOP keywords always revoke consent regardless of TCPA activation status
#   - START keywords grant consent via explicit opt-in mechanism
#   - Implied consent is NOT captured automatically on first inbound (prevents overwriting prior revocation)
#   - Customer creation is idempotent - findOrCreateCustomerByPhone handles existing customers
#   - Conversation creation is idempotent - checked before createConversation call

class IngestInboundSmsArgs:
    """Input arguments for ingestInboundSms orchestrator"""
    tenantId: TenantId                       # required, Tenant identifier for multi-tenant isolation
    vendor: string                           # required, Telephony vendor identifier (e.g. 'telnyx')
    message: InboundSmsMessage               # required, Parsed inbound SMS message from telephony adapter

IngestInboundSmsResult = IngestInboundSmsResultInserted | IngestInboundSmsResultDuplicate

class IngestInboundSmsResultInserted:
    """Successful message insertion result"""
    kind: string                             # required, Discriminator field with value 'inserted'
    message: Message                         # required, The persisted message record
    customerCreated: boolean                 # required, True if a new customer record was created, false if existing

class IngestInboundSmsResultDuplicate:
    """Duplicate message detection result (already ingested)"""
    kind: string                             # required, Discriminator field with value 'duplicate'

class InboundSmsMessage:
    """Parsed inbound SMS from telephony adapter (external type reference)"""
    pass

TenantId = primitive  # Tenant identifier type (external type reference)

class Message:
    """Persisted message record (external type reference)"""
    pass

async def ingestInboundSms(
    args: IngestInboundSmsArgs,
) -> Promise<IngestInboundSmsResult>:
    """
    Idempotently processes an inbound SMS message by finding/creating the customer and conversation, inserting the message, and handling TCPA keywords. Returns 'duplicate' on retry (same external_id) without creating duplicate records.

    Preconditions:
      - args.tenantId must be a valid TenantId
      - args.vendor must be a string (e.g. 'telnyx')
      - args.message must be a valid InboundSmsMessage with fromNumber, externalId, body, and receivedAt

    Postconditions:
      - Customer record exists for message.fromNumber under tenantId
      - Conversation exists for (tenantId, vendor, message.fromNumber)
      - Message is persisted with unique (vendor, externalId) if not duplicate
      - STOP keyword sets phone consent to 'revoked' with source 'stop_keyword'
      - START keyword sets phone consent to 'granted' with source 'explicit_optin'
      - Returns 'inserted' result with message and customerCreated flag on first ingestion
      - Returns 'duplicate' result on subsequent calls with same external_id

    Side effects: May create customer record in database, May create conversation record in database, May insert message record in database, May update phone consent state in database, Logs debug message when duplicate detected
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['IngestInboundSmsArgs', 'IngestInboundSmsResult', 'IngestInboundSmsResultInserted', 'IngestInboundSmsResultDuplicate', 'InboundSmsMessage', 'Message', 'ingestInboundSms']
