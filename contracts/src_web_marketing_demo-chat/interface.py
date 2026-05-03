# === Demo Chat Marketing Endpoint (src_web_marketing_demo-chat) v1 ===
#  Dependencies: hono, ../../agents/receptionist.js, ../../agents/runtime.js, ../../compliance/hipaa.js, ../../domain/types.js, ../../observability/logger.js, ../../persistence/conversations.js, ../../persistence/customer-emails.js, ../../persistence/demo-chat.js, ../../persistence/messages.js, ./demo-chat-supervisor.js
# Public POST /demo-chat endpoint for the marketing site. Implements a six-layer cost-control gate (fast-failure heuristics, IP blacklist, session lock, daily cost ceiling, supervisor intent check, message budget + quality check) to let visitors interact with Reeve receptionist agent a limited number of times. Gates engagement with HIPAA + TCPA compliance checks before surfacing replies. Disabled when REEVE_DEMO_CHAT_TENANT_ID is unset.

# Module invariants:
#   - COOKIE_NAME = 'reeve_demo_chat'
#   - COOKIE_MAX_AGE_S = 86400 (24 hours)
#   - ALLOWED_ORIGINS = {'https://reeve.tools', 'https://reeve-www.fly.dev', 'http://localhost:4321'}
#   - REJECTIONS_BEFORE_BLACKLIST = 3
#   - Session states: 'pending' | 'soft_rejected' | 'approved' | 'locked'
#   - Intent verdicts: 'approved' | 'soft_rejected' | 'locked'
#   - Quality verdicts: 'extend_budget' | (rejected, implicit)
#   - Message budget starts at 3, can extend to 7 after quality check
#   - Fast-failure thresholds: max length 2000, base64 blob 100+ chars, repeated lines 5+, printable ratio 50%
#   - Demo customer email format: 'demo-{sessionId}@reeve-demo.local'
#   - External thread vendor: 'demo-chat'
#   - Cost estimation for receptionist: ~2000 input tokens, ~200 output tokens
#   - Six-layer cost control applied in strict order: fast-failure → IP blacklist → session lock → daily ceiling → supervisor intent → message budget + quality

class DemoChatRoutesArgs:
    """Configuration arguments for demo chat routes including tenant ID, cost ceiling, and LLM transport"""
    demoTenantId: string | undefined = None  # optional, The tenant the demo runs against. Must have HIPAA + TCPA active. When unset, the surface is disabled entirely.
    dailyCeilingUsd: number                  # required, Maximum daily spend in USD for all demo chat sessions
    transport: AgentTransport                # required, The transport used for the supervisor + receptionist. Tests pass ScriptedTransport; production passes AnthropicTransport.

class DemoChatRequestBody:
    """JSON body structure for POST /demo-chat requests"""
    message: string = None                   # optional, The visitor's message text

DemoChatResponse = Any

def demoChatRoutes(
    args: DemoChatRoutesArgs,
) -> Hono:
    """
    Creates and configures a Hono app with POST /demo-chat endpoint implementing six-layer cost control gates. Returns disabled routes if demoTenantId is unset. Applies CORS middleware for cross-origin chat widget requests.

    Preconditions:
      - If args.demoTenantId is set, it must point to a tenant with HIPAA + TCPA active

    Postconditions:
      - Returns Hono app with CORS middleware applied to /demo-chat routes
      - If demoTenantId is unset, OPTIONS returns 204 and POST returns 503 with 'disabled' status
      - If demoTenantId is set, POST handler implements all six cost-control layers in order

    Side effects: Registers HTTP route handlers on Hono app, Registers CORS middleware
    Idempotent: no
    """
    ...

async def handleIntentCheck(
    c: Context,
    args: DemoChatRoutesArgs,
    session: DemoChatSession,
    message: string,
    isRetry: boolean,
) -> Promise<Response>:
    """
    Executes supervisor intent check (Layer 5) on visitor message. Calls checkIntent LLM, logs cost and reasoning, then updates session state based on verdict (approved → run receptionist, soft_rejected → return canned message, locked → lock session).

    Preconditions:
      - session.state must be 'pending' or 'soft_rejected'
      - message must be non-empty

    Postconditions:
      - Appends cost ledger entry for supervisor_intent call
      - Appends demo chat message with supervisor reasoning
      - If verdict is 'approved': updates session state to 'approved', messageCount to 1, returns receptionist response
      - If verdict is 'soft_rejected': updates session state to 'soft_rejected', appends agent message with SOFT_REJECT_MESSAGE, returns JSON with status 'soft_rejected'
      - If verdict is 'locked': updates session state to 'locked' with reason 'soft_rejected_twice', returns JSON with status 'locked' and askForEmail true

    Side effects: Calls checkIntent LLM via transport, Writes to cost ledger table, Writes to demo chat messages table, Updates demo chat session state
    Idempotent: no
    """
    ...

async def handleApprovedTurn(
    c: Context,
    args: DemoChatRoutesArgs,
    session: DemoChatSession,
    message: string,
) -> Promise<Response>:
    """
    Handles message from approved session (Layer 6). Enforces message budget with quality check at boundary (budget=3) and hard cap at budget=7. If under budget, increments message count and runs receptionist.

    Preconditions:
      - session.state === 'approved'
      - message must be non-empty

    Postconditions:
      - If messageCount >= messageBudget and messageBudget === 3: runs checkQuality, logs cost, if verdict 'extend_budget' updates budget to 7 and runs receptionist, else locks session with reason 'quality_check_rejected'
      - If messageCount >= messageBudget and messageBudget === 7: locks session with reason 'budget_exhausted'
      - If messageCount < messageBudget: increments messageCount and runs receptionist
      - Returns JSON response with status 'ok' or 'locked'

    Side effects: May call checkQuality LLM at budget boundary, Writes to cost ledger if quality check runs, Writes to demo chat messages if quality check runs, Updates session state (messageBudget, messageCount, or locks session)
    Idempotent: no
    """
    ...

async def runReceptionistAndRespond(
    c: Context,
    args: DemoChatRoutesArgs,
    session: DemoChatSession,
    message: string,
) -> Promise<Response>:
    """
    Runs receptionist agent with visitor message, creates/finds customer and conversation records, inserts inbound email, logs approximate cost, scans draft for PHI keywords (HIPAA gate demo), and returns response. If PHI detected, surfaces gate-fired message; otherwise returns receptionist's draft.

    Preconditions:
      - args.demoTenantId must be set (already validated in demoChatRoutes)
      - session must exist

    Postconditions:
      - Creates or finds customer with email 'demo-{sessionId}@reeve-demo.local'
      - Creates or finds conversation for external thread 'demo-chat' / sessionId
      - Inserts inbound email record
      - Runs receptionist agent and receives draft action
      - Appends cost ledger entry for receptionist call (estimated 2000 input, 200 output tokens)
      - Scans draft body for PHI keywords
      - If PHI detected: appends message with gate-fired warning, returns JSON with HIPAA gate message
      - If no draft body: returns JSON with 'flag for human review' message
      - Otherwise: appends agent message with draft, returns JSON with status 'ok' and reply text
      - Returns messageCount and messageBudget in response

    Side effects: Finds or creates customer record, Finds or creates conversation record, Inserts inbound email record, Calls runReceptionist via transport, Writes to cost ledger, Writes to demo chat messages
    Idempotent: no
    """
    ...

async def formatConversationContext(
    sessionId: string,
) -> Promise<string>:
    """
    Retrieves all demo chat messages for a session and formats them as a conversation transcript (Visitor: / Reeve: lines) for supervisor quality check.

    Postconditions:
      - Returns formatted conversation with visitor and agent messages only (excludes supervisor messages)
      - Format is 'Visitor: {body}\n\nReeve: {body}' for each turn

    Side effects: Reads from demo_chat_messages table
    Idempotent: no
    """
    ...

def readDraftBody(
    result: Awaited<ReturnType<typeof runReceptionist>>,
) -> string:
    """
    Extracts body field from receptionist action payload. Returns empty string if payload.body is not a string.

    Postconditions:
      - Returns payload.body if it is a string, otherwise empty string

    Side effects: none
    Idempotent: no
    """
    ...

def fastFailureCheck(
    message: string,
) -> string | null:
    """
    Fast-failure heuristics (Layer 1) to reject spam/abuse without DB or LLM calls. Checks for: message too long (>2000 chars), base64 blobs (100+ contiguous base64 chars), repeated lines (5+ identical consecutive lines), mostly non-printable characters (<50% printable).

    Postconditions:
      - Returns 'too_long' if message.length > 2000
      - Returns 'base64_blob' if message contains 100+ contiguous base64 characters
      - Returns 'repeated_lines' if 5+ consecutive identical lines found
      - Returns 'non_printable' if less than 50% of characters are printable ASCII
      - Returns null if all heuristics pass

    Side effects: none
    Idempotent: no
    """
    ...

def readIp(
    c: Context,
) -> string:
    """
    Extracts client IP address from request context. Checks X-Forwarded-For header first (returns first IP in comma-separated list), falls back to X-Real-IP, then 'unknown'.

    Postconditions:
      - Returns first IP from X-Forwarded-For if present
      - Otherwise returns X-Real-IP if present
      - Otherwise returns 'unknown'

    Side effects: none
    Idempotent: no
    """
    ...

def readCookie(
    header: string,
    name: string,
) -> string | null:
    """
    Parses cookie header string and extracts value for given cookie name.

    Postconditions:
      - Returns cookie value if name is found in header
      - Returns null if name is not found

    Side effects: none
    Idempotent: no
    """
    ...

def setCookie(
    c: Context,
    name: string,
    value: string,
    maxAgeSeconds: number,
) -> void:
    """
    Sets Set-Cookie header on response context. Uses SameSite=None;Secure for HTTPS (cross-origin chat widget), SameSite=Lax for HTTP (local dev). Always sets HttpOnly.

    Postconditions:
      - Sets Set-Cookie header on context with Path=/, Max-Age=maxAgeSeconds, HttpOnly
      - If URL starts with https://: SameSite=None; Secure
      - Otherwise: SameSite=Lax (no Secure flag)

    Side effects: Mutates response headers
    Idempotent: no
    """
    ...

def applyCorsHeaders(
    c: Context,
    res: Response,
) -> void:
    """
    CORS header mutator for demo chat cross-origin requests. Echoes request Origin if it's in ALLOWED_ORIGINS allowlist, sets Access-Control-Allow-Credentials for cookie sending, and configures allowed methods/headers.

    Postconditions:
      - If request Origin header is in ALLOWED_ORIGINS: sets Access-Control-Allow-Origin to that origin, Access-Control-Allow-Credentials=true, Access-Control-Allow-Methods='POST, OPTIONS', Access-Control-Allow-Headers='Content-Type', Access-Control-Max-Age='600', Vary='Origin'
      - If Origin not in allowlist: no headers set

    Side effects: Mutates response headers
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['DemoChatRoutesArgs', 'DemoChatRequestBody', 'DemoChatResponse', 'demoChatRoutes', 'handleIntentCheck', 'handleApprovedTurn', 'runReceptionistAndRespond', 'formatConversationContext', 'readDraftBody', 'fastFailureCheck', 'readIp', 'readCookie', 'setCookie', 'applyCorsHeaders']
