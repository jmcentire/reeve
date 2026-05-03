# === Message Persistence (src_persistence_messages) v1 ===
#  Dependencies: ../domain/types.js, ./actions.js, ./auth-pool.js, ./conversations.js, ./tenant-context.js
# Persistence layer for messages across multiple channels (email, SMS, voice). Provides idempotent ingest of inbound messages with deduplication on (tenant, vendor, external_id). Tracks message linkage to actions and retrieves messages awaiting draft generation across tenants.

# Module invariants:
#   - Messages have a unique constraint on (tenant_id, external_vendor, external_id) WHERE external_id IS NOT NULL
#   - Inbound messages with direction='inbound' and channel in ('email','sms','voice') are candidates for drafting when action_id IS NULL
#   - Email messages set channel='email', SMS messages set channel='sms', voice messages set channel='voice'
#   - SMS and voice messages always have NULL for bodyHtml, subject, and inReplyToExternalId
#   - Voice message body contains the transcript; recording stored separately in R2

MessageId = primitive  # Branded string type representing a unique message identifier

class Message:
    """A complete message record with channel, direction, and metadata"""
    id: MessageId                            # required
    tenantId: TenantId                       # required
    conversationId: ConversationId           # required
    customerId: CustomerId                   # required
    direction: string                        # required, Either 'inbound' or 'outbound'
    channel: string                          # required, One of: sms, voice, email, web, system
    body: string | null                      # required
    bodyHtml: string | null                  # required
    subject: string | null                   # required
    externalId: string | null                # required
    externalVendor: string | null            # required
    inReplyToExternalId: string | null       # required
    receivedAt: Date | null                  # required
    createdAt: Date                          # required

class Row:
    """Internal database row shape with snake_case column names"""
    id: string                               # required
    tenant_id: string                        # required
    conversation_id: string                  # required
    customer_id: string                      # required
    direction: string                        # required
    channel: string                          # required
    body: string | null                      # required
    body_html: string | null                 # required
    subject: string | null                   # required
    external_id: string | null               # required
    external_vendor: string | null           # required
    in_reply_to_external_id: string | null   # required
    received_at: Date | null                 # required
    created_at: Date                         # required

class InsertInboundEmailArgs:
    """Arguments for inserting an inbound email message"""
    conversationId: ConversationId           # required
    customerId: CustomerId                   # required
    externalId: string                       # required
    externalVendor: string                   # required
    subject: string | null                   # required
    bodyText: string | null                  # required
    bodyHtml: string | null                  # required
    inReplyToExternalId: string | null       # required
    receivedAt: Date                         # required

class InsertInboundSmsArgs:
    """Arguments for inserting an inbound SMS message"""
    conversationId: ConversationId           # required
    customerId: CustomerId                   # required
    externalId: string                       # required
    externalVendor: string                   # required
    bodyText: string                         # required
    receivedAt: Date                         # required

class InsertInboundVoiceArgs:
    """Arguments for inserting an inbound voice message (transcribed voicemail)"""
    conversationId: ConversationId           # required
    customerId: CustomerId                   # required
    externalId: string                       # required, Telnyx call session id or transcription id
    externalVendor: string                   # required
    transcript: string                       # required, The voice transcript stored in body field
    receivedAt: Date                         # required

class InboundMessageNeedingDraft:
    """An inbound message awaiting draft generation, with joined customer and tenant details"""
    id: MessageId                            # required
    tenantId: TenantId                       # required
    conversationId: ConversationId           # required
    customerId: CustomerId                   # required
    channel: string                          # required, One of: email, sms, voice
    subject: string | null                   # required
    body: string | null                      # required
    externalId: string | null                # required
    externalVendor: string | null            # required
    customerEmail: string | null             # required, First-known customer email; null for SMS
    customerPhone: string | null             # required, First-known customer phone in E.164; null for email
    customerDisplayName: string | null       # required
    tenantName: string                       # required

class NeedDraftRow:
    """Internal database row shape for messages needing draft with customer and tenant joins"""
    id: string                               # required
    tenant_id: string                        # required
    conversation_id: string                  # required
    customer_id: string                      # required
    channel: string                          # required
    subject: string | null                   # required
    body: string | null                      # required
    external_id: string | null               # required
    external_vendor: string | null           # required
    customer_email: string | null            # required
    customer_phone: string | null            # required
    customer_display_name: string | null     # required
    tenant_name: string                      # required

def messageId(
    s: string,
) -> MessageId:
    """
    Casts a string to a branded MessageId type

    Postconditions:
      - Returns input string branded as MessageId

    Side effects: none
    Idempotent: no
    """
    ...

def rowToMessage(
    row: Row,
) -> Message:
    """
    Transforms a database Row into a Message domain object with camelCase field names

    Postconditions:
      - Returns Message with all Row fields mapped from snake_case to camelCase
      - ID fields are cast to branded types (MessageId, TenantId, ConversationId, CustomerId)

    Side effects: none
    Idempotent: no
    """
    ...

async def insertInboundEmail(
    tenantId: TenantId,
    args: InsertInboundEmailArgs,
) -> Promise<Message | null>:
    """
    Inserts a new inbound email message with idempotent deduplication on (tenant, vendor, external_id). Returns null if duplicate exists.

    Preconditions:
      - args.externalId must be non-null for deduplication to work

    Postconditions:
      - Returns Message if insert succeeds (new message)
      - Returns null if conflict occurs (duplicate message already exists)
      - Direction is set to 'inbound'
      - Channel is set to 'email'

    Errors:
      - DatabaseError (DatabaseException): Database connection or query execution fails

    Side effects: Executes INSERT INTO messages with ON CONFLICT DO NOTHING, Uses tenant-scoped database client via withTenant
    Idempotent: yes
    """
    ...

async def insertInboundSms(
    tenantId: TenantId,
    args: InsertInboundSmsArgs,
) -> Promise<Message | null>:
    """
    Inserts a new inbound SMS message with idempotent deduplication on (tenant, vendor, external_id). Returns null if duplicate exists. Email-specific fields (bodyHtml, subject, inReplyToExternalId) are nulled.

    Preconditions:
      - args.externalId must be non-null for deduplication to work

    Postconditions:
      - Returns Message if insert succeeds (new message)
      - Returns null if conflict occurs (duplicate message already exists)
      - Direction is set to 'inbound'
      - Channel is set to 'sms'
      - bodyHtml, subject, and inReplyToExternalId are NULL

    Errors:
      - DatabaseError (DatabaseException): Database connection or query execution fails

    Side effects: Executes INSERT INTO messages with ON CONFLICT DO NOTHING, Uses tenant-scoped database client via withTenant
    Idempotent: yes
    """
    ...

async def insertInboundVoice(
    tenantId: TenantId,
    args: InsertInboundVoiceArgs,
) -> Promise<Message | null>:
    """
    Inserts a transcribed voicemail as a 'voice' channel message with idempotent deduplication on (tenant, vendor, external_id). Returns null if duplicate exists. The transcript is stored in body; recording lives in R2.

    Preconditions:
      - args.externalId must be non-null for deduplication to work

    Postconditions:
      - Returns Message if insert succeeds (new message)
      - Returns null if conflict occurs (duplicate message already exists)
      - Direction is set to 'inbound'
      - Channel is set to 'voice'
      - body contains the transcript
      - bodyHtml, subject, and inReplyToExternalId are NULL

    Errors:
      - DatabaseError (DatabaseException): Database connection or query execution fails

    Side effects: Executes INSERT INTO messages with ON CONFLICT DO NOTHING, Uses tenant-scoped database client via withTenant
    Idempotent: yes
    """
    ...

async def linkMessageToAction(
    tenantId: TenantId,
    messageId: MessageId,
    newActionId: ActionId,
) -> Promise<void>:
    """
    Sets the action_id pointer on a message to record that the message has been drafted and produced an action. Idempotent on a given (message, action) pair.

    Postconditions:
      - Message row with given messageId has action_id set to newActionId

    Errors:
      - DatabaseError (DatabaseException): Database connection or query execution fails

    Side effects: Executes UPDATE messages SET action_id = $2 WHERE id = $1, Uses tenant-scoped database client via withTenant
    Idempotent: yes
    """
    ...

async def listInboundMessagesNeedingDraft(
    limit: number,
) -> Promise<readonly InboundMessageNeedingDraft[]>:
    """
    Privileged cross-tenant query that returns inbound email, SMS, and voice messages awaiting draft generation (action_id IS NULL). Bypasses RLS and joins customer and tenant lookups to provide orchestrator with all needed data.

    Postconditions:
      - Returns up to 'limit' messages where direction='inbound', channel in ('email','sms','voice'), and action_id IS NULL
      - Results ordered by created_at ASC (oldest first)
      - Each result includes customer display name, tenant name, first-known email, and first-known phone

    Errors:
      - DatabaseError (DatabaseException): Database connection or query execution fails

    Side effects: Executes SELECT query joining messages, customers, and tenants tables, Uses privileged auth pool to bypass RLS
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['Message', 'Row', 'InsertInboundEmailArgs', 'InsertInboundSmsArgs', 'InsertInboundVoiceArgs', 'InboundMessageNeedingDraft', 'NeedDraftRow', 'messageId', 'rowToMessage', 'insertInboundEmail', 'DatabaseException', 'insertInboundSms', 'insertInboundVoice', 'linkMessageToAction', 'listInboundMessagesNeedingDraft']
