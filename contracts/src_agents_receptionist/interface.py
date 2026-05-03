# === Receptionist Agent Role (src_agents_receptionist) v1 ===
#  Dependencies: node:fs/promises, node:url, ../domain/role-catalog, ../domain/types, ../hypervisor/index, ../persistence/actions, ../persistence/conversation-timeline, ../persistence/conversations, ./runtime
# Receptionist agent role that drafts replies to inbound customer email and SMS messages. Given an inbound message and conversation timeline, it invokes an LLM to draft a reply, classifies the action through the hypervisor, and records the proposal as a pending action for operator review. In Phase 1, every action queues for human approval.

# Module invariants:
#   - Phase 1 queues every receptionist action regardless of confidence
#   - Confidence is hardcoded to 0.7 for all email and SMS proposals in v0
#   - Confidence is 0 for all flagged actions
#   - Flagged actions always have reviewClass 'sensitive'
#   - Empty body in email or SMS proposal triggers a flag instead of persisting empty draft
#   - Voice channel reuses SMS reply tool
#   - cachedPrompt is set once and reused for all subsequent loadReceptionistPrompt calls
#   - Tool selection is channel-dependent: EMAIL_TOOLS for email, SMS_TOOLS for sms/voice
#   - Unknown or mismatched tool calls are treated as flags
#   - All actions include hypervisor decision and rationale in the action's rationale field
#   - Timeline is sorted chronologically (oldest first) before rendering in user context

class ReceptionistInput:
    """Input data for receptionist agent containing tenant context, inbound message details, and conversation timeline"""
    tenantId: TenantId                       # required, Tenant identifier
    operatorBusinessName: string             # required, Business name of the operator for prompt customization
    customerId: CustomerId | null            # required, Customer identifier if known
    conversationId: ConversationId | null    # required, Conversation thread identifier if applicable
    correlationId: string | null             # required, Correlation identifier for tracking
    channel: string = None                   # optional, Message channel: 'email', 'sms', or 'voice'. Defaults to 'email'
    inboundFrom: string                      # required, RFC 5322 address (email) or display+phone (sms/voice)
    inboundFromAddress: string               # required, Bare email address or E.164 phone number
    inboundSubject: string                   # required, Subject line of inbound message
    inboundBody: string                      # required, Body text of inbound message
    recentTimeline: readonly TimelineItem[] = None # optional, Recent conversation timeline items for context

class ReceptionistRunArgs:
    """Arguments for running the receptionist agent"""
    transport: AgentTransport                # required, Transport layer for LLM invocation
    input: ReceptionistInput                 # required, Input data for the receptionist run

class ReceptionistRunResult:
    """Result of a receptionist agent run"""
    action: Action                           # required, The created action record
    decision: Decision                       # required, The hypervisor decision on the action

class AgentTool:
    """Tool definition for agent LLM invocation"""
    name: string                             # required, Tool name identifier
    description: string                      # required, Tool description for LLM
    inputSchema: object                      # required, JSON schema for tool input

async def loadReceptionistPrompt() -> Promise<string>:
    """
    Loads the receptionist system prompt from disk, with caching. Reads from src/agents/prompts/receptionist.md relative to the module. Returns cached value on subsequent calls.

    Preconditions:
      - File src/agents/prompts/receptionist.md must exist and be readable

    Postconditions:
      - Returns the prompt text as a string
      - Caches the result in module-level cachedPrompt variable

    Errors:
      - file_not_found (Error): Prompt file does not exist at expected path
      - read_error (Error): File cannot be read due to permissions or I/O error

    Side effects: reads_file, mutates_state
    Idempotent: no
    """
    ...

async def runReceptionist(
    args: ReceptionistRunArgs,
) -> Promise<ReceptionistRunResult>:
    """
    Main entry point for receptionist agent. Loads the prompt, builds user context from the inbound message and timeline, invokes the LLM with channel-specific tools (email or SMS), processes the tool call result, and persists the proposed action with hypervisor classification.

    Preconditions:
      - args.transport must be a valid AgentTransport
      - args.input must contain valid tenantId, operatorBusinessName, inboundFromAddress, and inboundBody

    Postconditions:
      - Returns an action and decision
      - Action is persisted via createAction
      - Decision reflects hypervisor classification

    Errors:
      - prompt_load_error (Error): loadReceptionistPrompt fails
      - transport_error (Error): LLM transport.run fails
      - persist_error (Error): createAction fails to persist action

    Side effects: network_call, writes_file, mutates_state
    Idempotent: no
    """
    ...

def buildUserContext(
    input: ReceptionistInput,
    channel: string,
) -> string:
    """
    Constructs the user message text for the LLM by formatting the inbound message and timeline. Channel-specific formatting for email, SMS, and voice (transcribed voicemail). Timeline items are sorted chronologically and rendered newest-last.

    Preconditions:
      - input.inboundFrom and input.inboundBody must be present
      - channel must be 'email', 'sms', or 'voice'

    Postconditions:
      - Returns a formatted string with message header and body
      - If recentTimeline is present and non-empty, appends sorted timeline section

    Side effects: none
    Idempotent: no
    """
    ...

async def persistEmailProposal(
    input: ReceptionistInput,
    toolInput: Readonly<Record<string, unknown>>,
    turn: object,
) -> Promise<ReceptionistRunResult>:
    """
    Persists an email reply proposal. Extracts to, subject, body, and reasoning from tool input. Validates that body is non-empty. Classifies action via hypervisor, gets current phase, makes decision, and creates action record with confidence 0.7. If body is empty, calls persistFlagged instead.

    Preconditions:
      - toolInput should contain to, subject, body, reasoning fields
      - input.tenantId must be valid

    Postconditions:
      - If body is empty or missing, returns persistFlagged result
      - Otherwise creates action with type 'send_email_reply' and disposition 'pending' or 'rejected' based on decision

    Errors:
      - createAction_error (Error): Database write fails
      - hypervisor_error (Error): classifyAction or getCurrentPhase fails

    Side effects: writes_file
    Idempotent: no
    """
    ...

async def persistSmsProposal(
    input: ReceptionistInput,
    toolInput: Readonly<Record<string, unknown>>,
    turn: object,
) -> Promise<ReceptionistRunResult>:
    """
    Persists an SMS reply proposal. Extracts to, body, and reasoning from tool input. Validates that body is non-empty. Classifies action via hypervisor, gets current phase, makes decision, and creates action record with confidence 0.7. If body is empty, calls persistFlagged instead.

    Preconditions:
      - toolInput should contain to, body, reasoning fields
      - input.tenantId must be valid

    Postconditions:
      - If body is empty or missing, returns persistFlagged result
      - Otherwise creates action with type 'send_sms_reply' and disposition 'pending' or 'rejected' based on decision

    Errors:
      - createAction_error (Error): Database write fails
      - hypervisor_error (Error): classifyAction or getCurrentPhase fails

    Side effects: writes_file
    Idempotent: no
    """
    ...

async def persistFlagged(
    input: ReceptionistInput,
    reason: string,
    agentText: string | null,
) -> Promise<ReceptionistRunResult>:
    """
    Persists a flagged message action when the agent cannot draft a reply or encounters an error. Creates action with type 'flag_for_human_review', reviewClass 'sensitive', confidence 0, and disposition 'pending'. Records the flag reason in rationale.

    Preconditions:
      - input.tenantId must be valid

    Postconditions:
      - Creates action with type 'flag_for_human_review'
      - Action reviewClass is always 'sensitive'
      - Action disposition is 'pending'

    Errors:
      - createAction_error (Error): Database write fails
      - hypervisor_error (Error): getCurrentPhase fails

    Side effects: writes_file
    Idempotent: no
    """
    ...

def readString(
    value: unknown,
) -> string | null:
    """
    Type guard utility that returns the input if it is a string, otherwise returns null. Used to safely extract string fields from unknown LLM tool input.

    Postconditions:
      - Returns value if typeof value === 'string'
      - Returns null otherwise

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['ReceptionistInput', 'ReceptionistRunArgs', 'ReceptionistRunResult', 'AgentTool', 'loadReceptionistPrompt', 'Error', 'runReceptionist', 'buildUserContext', 'persistEmailProposal', 'persistSmsProposal', 'persistFlagged', 'readString']
