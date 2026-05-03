# === Agent Orchestrator (src_agents_orchestrator) v1 ===
#  Dependencies: ../domain/types, ../persistence/conversations, ../persistence/messages, ./receptionist, ./runtime
# Routes inbound messages (email, SMS, voice) to the appropriate agent role. In v0 all routes are fixed to the receptionist role; v0.1 will classify intent and route to specialized roles (scheduler, pricing, collections, summarizer). The orchestrator accepts an injected LLM transport for testability and per-tenant model swapping.

# Module invariants:
#   - All three orchestrate functions currently route to runReceptionist (v0 behavior)
#   - Email addresses are normalized to lowercase before processing
#   - SMS and voice channels set inboundSubject to empty string
#   - Voice channel uses 'voice' channel identifier but replies via SMS in v0
#   - All orchestrate functions link the resulting action back to the message via linkMessageToAction
#   - inboundFrom format: 'DisplayName <address>' when both are available and distinct, otherwise just the address/phone

class OrchestrateInboundEmailArgs:
    """Input arguments for orchestrating an inbound email message"""
    transport: AgentTransport                # required, Injected LLM transport for testability and per-tenant model swapping
    tenantId: TenantId                       # required, ID of the tenant (business) receiving the email
    tenantName: string                       # required, Display name of the tenant business
    messageId: MessageId                     # required, ID of the persisted inbound message
    customerId: CustomerId                   # required, ID of the customer sending the email
    conversationId: ConversationId           # required, ID of the conversation thread
    customerEmail: string | null             # required, Customer's email address (nullable)
    customerDisplayName: string | null       # required, Customer's display name (nullable)
    inboundSubject: string                   # required, Email subject line
    inboundBody: string                      # required, Email body content

class OrchestrateInboundSmsArgs:
    """Input arguments for orchestrating an inbound SMS message"""
    transport: AgentTransport                # required, Injected LLM transport for testability and per-tenant model swapping
    tenantId: TenantId                       # required, ID of the tenant (business) receiving the SMS
    tenantName: string                       # required, Display name of the tenant business
    messageId: MessageId                     # required, ID of the persisted inbound message
    customerId: CustomerId                   # required, ID of the customer sending the SMS
    conversationId: ConversationId           # required, ID of the conversation thread
    customerPhone: string | null             # required, Customer's phone number (nullable)
    customerDisplayName: string | null       # required, Customer's display name (nullable)
    inboundBody: string                      # required, SMS body content

class OrchestrateInboundVoiceArgs:
    """Input arguments for orchestrating a transcribed inbound voicemail"""
    transport: AgentTransport                # required, Injected LLM transport for testability and per-tenant model swapping
    tenantId: TenantId                       # required, ID of the tenant (business) receiving the voicemail
    tenantName: string                       # required, Display name of the tenant business
    messageId: MessageId                     # required, ID of the persisted inbound message
    customerId: CustomerId                   # required, ID of the customer leaving the voicemail
    conversationId: ConversationId           # required, ID of the conversation thread
    customerPhone: string | null             # required, Customer's phone number (nullable)
    customerDisplayName: string | null       # required, Customer's display name (nullable)
    transcript: string                       # required, Transcribed voicemail content; recording bytes are stored in R2 and linked via voice_calls table

class OrchestrateInboundEmailResult:
    """Result of orchestrating an inbound email (alias for ReceptionistRunResult)"""
    pass

class OrchestrateInboundSmsResult:
    """Result of orchestrating an inbound SMS (alias for ReceptionistRunResult)"""
    pass

class OrchestrateInboundVoiceResult:
    """Result of orchestrating an inbound voicemail (alias for ReceptionistRunResult)"""
    pass

async def orchestrateInboundEmail(
    args: OrchestrateInboundEmailArgs,
) -> OrchestrateInboundEmailResult:
    """
    Routes an inbound email to the receptionist role and persists the resulting action. Normalizes customer email to lowercase, builds a display-name-plus-address string, calls runReceptionist with channel='email', then links the returned action back to the message via linkMessageToAction.

    Preconditions:
      - args.transport must be a valid AgentTransport instance
      - args.tenantId, args.messageId, args.customerId, args.conversationId must be valid IDs
      - args.tenantName must be a non-empty string
      - args.inboundSubject and args.inboundBody must be strings

    Postconditions:
      - result.action is persisted and linked to args.messageId via linkMessageToAction
      - The message is marked as processed (action_id set) so the next draft cycle skips it

    Errors:
      - ReceptionistError (Exception from runReceptionist): runReceptionist fails (LLM error, validation failure, etc.)
      - LinkMessageError (Exception from linkMessageToAction): linkMessageToAction fails (database write error)

    Side effects: Calls runReceptionist (which may invoke external LLM via transport), Writes to messages table via linkMessageToAction
    Idempotent: no
    """
    ...

async def orchestrateInboundSms(
    args: OrchestrateInboundSmsArgs,
) -> OrchestrateInboundSmsResult:
    """
    Routes an inbound SMS to the receptionist role. SMS has no subject; builds inboundFrom from phone + display name, sets channel='sms', then persists the resulting action.

    Preconditions:
      - args.transport must be a valid AgentTransport instance
      - args.tenantId, args.messageId, args.customerId, args.conversationId must be valid IDs
      - args.tenantName must be a non-empty string
      - args.inboundBody must be a string

    Postconditions:
      - result.action is persisted and linked to args.messageId via linkMessageToAction
      - The message is marked as processed (action_id set)

    Errors:
      - ReceptionistError (Exception from runReceptionist): runReceptionist fails (LLM error, validation failure, etc.)
      - LinkMessageError (Exception from linkMessageToAction): linkMessageToAction fails (database write error)

    Side effects: Calls runReceptionist (which may invoke external LLM via transport), Writes to messages table via linkMessageToAction
    Idempotent: no
    """
    ...

async def orchestrateInboundVoice(
    args: OrchestrateInboundVoiceArgs,
) -> OrchestrateInboundVoiceResult:
    """
    Routes a transcribed voicemail to the receptionist role. Sets channel='voice' (which exposes SMS reply tool for v0 voicemail responses), builds inboundFrom from phone + display name, passes transcript as inboundBody, then persists the resulting action.

    Preconditions:
      - args.transport must be a valid AgentTransport instance
      - args.tenantId, args.messageId, args.customerId, args.conversationId must be valid IDs
      - args.tenantName must be a non-empty string
      - args.transcript must be a string (voicemail already transcribed)

    Postconditions:
      - result.action is persisted and linked to args.messageId via linkMessageToAction
      - The message is marked as processed (action_id set)

    Errors:
      - ReceptionistError (Exception from runReceptionist): runReceptionist fails (LLM error, validation failure, etc.)
      - LinkMessageError (Exception from linkMessageToAction): linkMessageToAction fails (database write error)

    Side effects: Calls runReceptionist (which may invoke external LLM via transport), Writes to messages table via linkMessageToAction
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['OrchestrateInboundEmailArgs', 'OrchestrateInboundSmsArgs', 'OrchestrateInboundVoiceArgs', 'OrchestrateInboundEmailResult', 'OrchestrateInboundSmsResult', 'OrchestrateInboundVoiceResult', 'orchestrateInboundEmail', 'Exception from runReceptionist', 'Exception from linkMessageToAction', 'orchestrateInboundSms', 'orchestrateInboundVoice']
