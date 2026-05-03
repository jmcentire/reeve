# === Demo Chat Persistence (src_persistence_demo-chat) v1 ===
#  Dependencies: ./auth-pool.js
# Pre-tenant database persistence layer for the marketing-site demo chat surface. Manages sessions, messages, IP blacklist, and cost ledger. All access goes through the auth pool without RLS scope since visitors don't have tenants. Provides abuse mitigation via IP blacklisting and rejection tracking.

# Module invariants:
#   - All database access goes through the auth pool (getAuthPool())
#   - No RLS scope — visitors don't have tenants
#   - SESSION_COLUMNS constant defines the full column list for session queries
#   - Message budget is restricted to literal values 3 or 7
#   - Default blacklist duration is 24 hours (86400000 ms)
#   - Default rejection window is 1 hour (3600000 ms)
#   - Cost is tracked in micro-USD (1 USD = 1,000,000 micro-USD)
#   - Today's spend calculation uses UTC date truncation
#   - locked_at is automatically set when state transitions to 'locked' and preserves existing value if already set (COALESCE)
#   - Blacklist uses UPSERT pattern to update existing entries
#   - Messages are ordered by created_at ASC when listing
#   - Supervisor rejections are identified by role='supervisor' and meta.verdict in ('soft_rejected', 'locked')

class DemoChatState(Enum):
    """State of a demo chat session lifecycle"""
    pending = "pending"
    soft_rejected = "soft_rejected"
    approved = "approved"
    locked = "locked"

class DemoChatRole(Enum):
    """Role type for chat message participants"""
    visitor = "visitor"
    agent = "agent"
    supervisor = "supervisor"
    system = "system"

class DemoChatCallKind(Enum):
    """Type of LLM call for cost tracking"""
    supervisor_intent = "supervisor_intent"
    supervisor_quality = "supervisor_quality"
    receptionist = "receptionist"

class DemoChatSession:
    """A demo chat session with state tracking and budget management"""
    id: string                               # required, Unique session identifier
    ipAddress: string | null                 # required, Client IP address
    userAgent: string | null                 # required, Client user agent string
    state: DemoChatState                     # required, Current session state
    messageCount: number                     # required, Number of messages in session
    messageBudget: 3 | 7                     # required, Maximum allowed messages
    lockedAt: Date | null                    # required, Timestamp when session was locked
    lockedReason: string | null              # required, Reason for locking the session
    registeredBetaInterestId: string | null  # required, Associated beta interest registration ID
    createdAt: Date                          # required, Session creation timestamp
    updatedAt: Date                          # required, Last update timestamp

class SessionRow:
    """Database row representation of demo_chat_session table"""
    id: string                               # required
    ip_address: string | null                # required
    user_agent: string | null                # required
    state: DemoChatState                     # required
    message_count: number                    # required
    message_budget: 3 | 7                    # required
    locked_at: Date | null                   # required
    locked_reason: string | null             # required
    registered_beta_interest_id: string | null # required
    created_at: Date                         # required
    updated_at: Date                         # required

class UpdateDemoChatSessionArgs:
    """Optional fields for atomic session update. locked_at is set automatically when state transitions to 'locked'."""
    state: DemoChatState = None              # optional
    messageCount: number = None              # optional
    messageBudget: 3 | 7 = None              # optional
    lockedReason: string = None              # optional
    registeredBetaInterestId: string = None  # optional

class DemoChatMessage:
    """A single message within a demo chat session"""
    id: string                               # required, Unique message identifier
    sessionId: string                        # required, Parent session ID
    role: DemoChatRole                       # required, Message sender role
    body: string                             # required, Message text content
    meta: Record<string, unknown>            # required, Additional metadata (includes verdict for supervisor messages)
    createdAt: Date                          # required, Message creation timestamp

class MessageRow:
    """Database row representation of demo_chat_message table"""
    id: string                               # required
    session_id: string                       # required
    role: DemoChatRole                       # required
    body: string                             # required
    meta: Record<string, unknown>            # required
    created_at: Date                         # required

class BlacklistEntry:
    """IP blacklist entry with expiration"""
    ipAddress: string                        # required
    reason: string                           # required
    blacklistedAt: Date                      # required
    expiresAt: Date                          # required

def rowToSession(
    row: SessionRow,
) -> DemoChatSession:
    """
    Converts a database SessionRow to a DemoChatSession object, mapping snake_case DB fields to camelCase domain model

    Postconditions:
      - Returns a DemoChatSession with all fields mapped from the input row

    Side effects: none
    Idempotent: no
    """
    ...

async def createDemoChatSession(
    args: {ipAddress?: string | null, userAgent?: string | null},
) -> Promise<DemoChatSession>:
    """
    Creates a new demo chat session in the database with optional IP and user agent tracking

    Postconditions:
      - Session is inserted into demo_chat_session table
      - Returns a DemoChatSession with server-generated id, default state, timestamps

    Errors:
      - NoRowReturned (Error): Database INSERT does not return a row
          message: createDemoChatSession: no row returned

    Side effects: Writes to demo_chat_session table via auth pool
    Idempotent: no
    """
    ...

async def getDemoChatSession(
    id: string,
) -> Promise<DemoChatSession | null>:
    """
    Retrieves a demo chat session by ID, returning null if not found

    Postconditions:
      - Returns DemoChatSession if session exists
      - Returns null if session does not exist

    Side effects: Reads from demo_chat_session table via auth pool
    Idempotent: no
    """
    ...

async def updateDemoChatSession(
    id: string,
    args: UpdateDemoChatSessionArgs,
) -> Promise<DemoChatSession>:
    """
    Atomically updates a demo chat session. Only supplied fields are written. locked_at is set automatically when state transitions to 'locked'. Returns existing session unchanged if no fields provided.

    Postconditions:
      - If args is empty, returns existing session via getDemoChatSession
      - If state='locked', locked_at is set to now() if not already set
      - Returns updated DemoChatSession with modified fields

    Errors:
      - SessionNotFound (Error): Session ID does not exist in database
          message: updateDemoChatSession: session {id} not found

    Side effects: Reads and writes to demo_chat_session table via auth pool
    Idempotent: no
    """
    ...

async def appendDemoChatMessage(
    args: {sessionId: string, role: DemoChatRole, body: string, meta?: Record<string, unknown>},
) -> Promise<DemoChatMessage>:
    """
    Appends a new message to a demo chat session with role, body, and optional metadata

    Postconditions:
      - Message is inserted into demo_chat_message table
      - Returns DemoChatMessage with server-generated id and timestamp

    Errors:
      - NoRowReturned (Error): Database INSERT does not return a row
          message: appendDemoChatMessage: no row returned

    Side effects: Writes to demo_chat_message table via auth pool
    Idempotent: no
    """
    ...

async def listDemoChatMessages(
    sessionId: string,
) -> Promise<readonly DemoChatMessage[]>:
    """
    Retrieves all messages for a session, ordered by creation timestamp ascending

    Postconditions:
      - Returns array of DemoChatMessage sorted by createdAt ASC
      - Returns empty array if no messages exist for session

    Side effects: Reads from demo_chat_message table via auth pool
    Idempotent: no
    """
    ...

async def isIpBlacklisted(
    ipAddress: string,
) -> Promise<boolean>:
    """
    Checks if an IP address is currently blacklisted (has non-expired entry in demo_chat_blacklist)

    Postconditions:
      - Returns true if IP has at least one blacklist entry with expires_at > now()
      - Returns false otherwise

    Side effects: Reads from demo_chat_blacklist table via auth pool
    Idempotent: no
    """
    ...

async def blacklistIp(
    args: {ipAddress: string, reason: string, durationMs?: number},
) -> Promise<void>:
    """
    Blacklists an IP address with a reason and optional duration. Uses UPSERT to update existing entries. Defaults to 24-hour duration.

    Postconditions:
      - IP is inserted or updated in demo_chat_blacklist table
      - expires_at is set to now() + durationMs
      - If IP already exists, reason, blacklisted_at, and expires_at are updated

    Side effects: Writes to demo_chat_blacklist table via auth pool
    Idempotent: no
    """
    ...

async def appendCostLedger(
    args: {sessionId: string, callKind: DemoChatCallKind, costMicroUsd: number, inputTokens?: number, outputTokens?: number, cachedTokens?: number},
) -> Promise<void>:
    """
    Records an LLM call cost and token usage to the demo_chat_cost_ledger for budget tracking

    Postconditions:
      - Cost entry is inserted into demo_chat_cost_ledger table

    Side effects: Writes to demo_chat_cost_ledger table via auth pool
    Idempotent: no
    """
    ...

async def todaySpendUsd() -> Promise<number>:
    """
    Returns cumulative spend in USD for today (UTC date). Used to enforce daily budget ceiling before LLM calls.

    Postconditions:
      - Returns sum of cost_micro_usd / 1,000,000 for all entries where occurred_at >= start of today UTC
      - Returns 0 if no entries exist for today

    Side effects: Reads from demo_chat_cost_ledger table via auth pool
    Idempotent: no
    """
    ...

async def recentRejectionsForIp(
    ipAddress: string,
    windowMs: number = 3600000,
) -> Promise<number>:
    """
    Counts recent supervisor rejections from an IP within a time window. Used for auto-blacklisting after 3 fast-failure or supervisor-rejection events from same IP within an hour.

    Postconditions:
      - Returns count of supervisor messages with verdict='soft_rejected' or 'locked' from the IP within windowMs
      - Returns 0 if no rejections found

    Side effects: Reads from demo_chat_message and demo_chat_session tables via auth pool
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['DemoChatState', 'DemoChatRole', 'DemoChatCallKind', 'DemoChatSession', 'SessionRow', 'UpdateDemoChatSessionArgs', 'DemoChatMessage', 'MessageRow', 'BlacklistEntry', 'rowToSession', 'createDemoChatSession', 'Error', 'getDemoChatSession', 'updateDemoChatSession', 'appendDemoChatMessage', 'listDemoChatMessages', 'isIpBlacklisted', 'blacklistIp', 'appendCostLedger', 'todaySpendUsd', 'recentRejectionsForIp']
