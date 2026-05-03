# === Operator-Facing Agent (src_agents_operator) v1 ===
#  Dependencies: node:fs/promises, node:url, ../domain/job-routing.js, ../domain/operator-authority.js, ../domain/role-catalog.js, ../domain/types.js, ../hypervisor/index.js, ../jobs/pricing-bootstrap-from-onboarding.js, ../observability/logger.js, ../persistence/actions.js, ../persistence/conversation-timeline.js, ../persistence/customer-emails.js, ../persistence/customer-profile.js, ../persistence/customers.js, ../persistence/operator-chat.js, ../persistence/operators.js, ../persistence/tenant-onboarding.js, ./runtime.js
# Synchronous conversational agent for operators. Provides read-only lookups (customer search, timeline, technician ranking) and queues configuration proposals through the hypervisor. Implements a bounded tool-use loop (MAX_TURNS=4) to prevent unbounded token consumption. Rendering tools produce structured UI payloads; proposal tools queue actions for operator review; action-only tools fire background jobs.

# Module invariants:
#   - MAX_TURNS = 4 — agent tool-use loop bounded to prevent unbounded token consumption
#   - MAX_TIMELINE_ITEMS = 20 — timeline queries capped at 20 items
#   - FIND_CUSTOMER_LIMIT = 5 — customer search returns at most 5 candidates
#   - RENDERING_TOOLS = {'render_customer_profile', 'find_eligible_operators'} — tools that produce structured UI payloads and terminate the loop
#   - PROPOSAL_TOOLS = {'propose_tenant_policy'} — tools that queue hypervisor-gated actions and terminate the loop
#   - ACTION_ONLY_TOOLS = {'refresh_pricing_scrape'} — tools that fire background jobs without view payloads or queued actions
#   - cachedPrompt cached after first loadOperatorPrompt call
#   - Policy proposals always have confidence=1.0 (operator-initiated)
#   - Rejected proposals are persisted with disposition='rejected' for audit trail
#   - Only owner role can propose policy changes (enforced at tool boundary before hypervisor)

class RunOperatorTurnArgs:
    """Input parameters for executing one operator chat turn."""
    transport: AgentTransport                # required, LLM transport for agent inference.
    tenantId: TenantId                       # required, Tenant scope for data access.
    tenantName: string                       # required, Human-readable tenant name for prompt personalization.
    operatorId: OperatorId                   # required, Operator issuing the message.
    pricingBootstrapEnqueue: PricingBootstrapEnqueue | undefined = None # optional, Optional pg-boss-backed enqueue for pricing scrape jobs. Falls back to inline when unset (dev/test).
    operatorRole: OperatorRole               # required, Operator's role for authority checks and hypervisor classification.
    operatorMessage: string                  # required, The operator's chat message.

class RunOperatorTurnResult:
    """Result of executing one operator chat turn."""
    operatorTurn: ChatTurn                   # required, Persisted operator message.
    agentTurn: ChatTurn                      # required, Persisted agent reply with optional view payload or action_id.
    toolCallsMade: number                    # required, Count of tools invoked during the turn.

class CustomerCandidate:
    """A customer search result."""
    customerId: string                       # required, Unique customer identifier.
    displayName: string | null               # required, Customer display name (null when found by email).
    email: string | null                     # required, Customer email (null when found by name).

class RenderedView:
    """Result of a rendering tool (customer profile, operator ranking)."""
    summary: string                          # required, Agent's one-line summary (becomes chat turn content).
    payload: Record<string, unknown> | null  # required, Structured view payload for the UI. Null when rendering failed.

class ProposalResult:
    """Result of a proposal tool (policy change)."""
    summary: string                          # required, Agent's one-line summary (becomes chat turn content).
    actionId: ActionId | null                # required, ID of the queued action. Null when proposal rejected or failed.

class ActionOnlyResult:
    """Result of an action-only tool (background job trigger)."""
    summary: string                          # required, Agent's one-line summary (becomes chat turn content).

class AgentTool:
    """Tool specification for agent runtime."""
    name: string                             # required
    description: string                      # required
    inputSchema: Record<string, unknown>     # required

async def loadOperatorPrompt() -> Promise<string>:
    """
    Loads and caches the operator agent's system prompt from disk. Returns cached value on subsequent calls.

    Preconditions:
      - prompts/operator.md exists at import.meta.url

    Postconditions:
      - Result is cached in cachedPrompt for subsequent calls

    Side effects: reads_file
    Idempotent: yes
    """
    ...

async def runOperatorTurn(
    args: RunOperatorTurnArgs,
) -> Promise<RunOperatorTurnResult>:
    """
    Executes one synchronous operator chat turn. Persists operator message, runs agent tool-use loop (up to MAX_TURNS), persists agent reply with optional view payload or action_id. Handles three tool categories: rendering (structured UI), proposal (hypervisor-gated actions), action-only (background jobs).

    Preconditions:
      - args.transport is connected and operational
      - args.tenantId exists in database
      - args.operatorId exists and belongs to tenant

    Postconditions:
      - Operator message persisted as ChatTurn with role='operator'
      - Agent reply persisted as ChatTurn with role='agent'
      - toolCallsMade <= MAX_TURNS (4)
      - If rendering tool called: agentTurn.payload.view contains structured data
      - If proposal tool called: agentTurn.actionId points to queued action
      - If MAX_TURNS exceeded: agent reply is fallback error message

    Errors:
      - transport_failure (propagated exception): LLM transport fails
      - persistence_failure (propagated exception): appendChatTurn or createAction fails

    Side effects: Writes operator message to operator-chat, Writes agent reply to operator-chat, Calls LLM via transport (up to MAX_TURNS times), May create action via hypervisor (proposal tools), May enqueue background job (action-only tools), Logs warning if MAX_TURNS exceeded
    Idempotent: no
    """
    ...

async def runTool(
    tenantId: TenantId,
    name: string,
    input: Record<string, unknown>,
) -> Promise<unknown>:
    """
    Dispatches read-only tool calls (find_customer_by_query, get_customer_timeline). Returns tool result or error object.

    Postconditions:
      - Returns structured data for known tools
      - Returns {error: string} for unknown tools or invalid inputs

    Errors:
      - unknown_tool (error object: {error: 'unknown tool: <name>'}): name is not 'find_customer_by_query' or 'get_customer_timeline'
          structure: object with error field
      - missing_customer_id (error object: {error: 'customerId is required'}): get_customer_timeline called without customerId
          structure: object with error field

    Side effects: Reads customer data from persistence layer
    Idempotent: yes
    """
    ...

async def findCustomerByQuery(
    tenantId: TenantId,
    query: string,
) -> Promise<readonly CustomerCandidate[]>:
    """
    Searches customers by email (exact match via index) or display name (substring scan). Returns up to FIND_CUSTOMER_LIMIT (5) candidates.

    Postconditions:
      - Returns empty array if query is empty after trim
      - Returns 0-1 results if query contains '@' (email exact match)
      - Returns 0-5 results otherwise (display name substring)
      - Display name matches are case-insensitive

    Side effects: Queries customer-emails index (when query contains '@'), Scans all customers for display name (when query does not contain '@')
    Idempotent: yes
    """
    ...

async def runRenderingTool(
    tenantId: TenantId,
    name: string,
    input: Record<string, unknown>,
) -> Promise<RenderedView>:
    """
    Executes rendering tools (render_customer_profile, find_eligible_operators) that produce structured UI payloads. Returns RenderedView with summary and payload.

    Postconditions:
      - Returns payload=null and error summary when rendering fails
      - Returns payload with kind='customer_profile' or 'eligible_operators' on success

    Errors:
      - unknown_rendering_tool (RenderedView with null payload and error summary): name is not recognized
      - missing_customer_id (RenderedView with null payload and error summary): render_customer_profile called without customerId
      - customer_not_found (RenderedView with null payload and error summary): getCustomerProfile returns null

    Side effects: Reads customer profile (render_customer_profile), Reads active operators and ranks them (find_eligible_operators)
    Idempotent: yes
    """
    ...

async def findEligibleOperators(
    tenantId: TenantId,
    input: Record<string, unknown>,
) -> Promise<RenderedView>:
    """
    Ranks tenant's active job-eligible operators (owner, journeyman, apprentice) against job parameters using domain/job-routing.rankCandidates. Returns RenderedView with ranked candidates.

    Postconditions:
      - Returns payload=null if no active operators exist
      - Returns payload.kind='eligible_operators' with ranked candidates otherwise
      - Scores are rounded to 3 decimal places

    Side effects: Reads active operators with roles [owner, journeyman, apprentice], Calls domain/job-routing.rankCandidates
    Idempotent: yes
    """
    ...

def serializeCustomerProfile(
    profile: CustomerProfile,
) -> Record<string, unknown>:
    """
    Converts CustomerProfile domain object to wire-format JSON. Dates become ISO strings for JSONB roundtrip through Postgres.

    Postconditions:
      - All Date fields converted to ISO 8601 strings
      - Structure matches wire-format schema for customer_profile view

    Side effects: none
    Idempotent: yes
    """
    ...

async def runActionOnlyTool(
    tenantId: TenantId,
    name: string,
    input: Record<string, unknown>,
    enqueue: PricingBootstrapEnqueue | undefined,
) -> Promise<ActionOnlyResult>:
    """
    Executes action-only tools (refresh_pricing_scrape) that fire background jobs without producing view payloads or queued actions. Returns ActionOnlyResult with summary.

    Postconditions:
      - Returns summary explaining outcome (success, missing URL, enqueue disabled, enqueue failure)

    Errors:
      - unknown_action_tool (ActionOnlyResult with error summary): name is not recognized

    Side effects: May enqueue pricing-bootstrap job when enqueue function provided
    Idempotent: no
    """
    ...

async def refreshPricingScrape(
    tenantId: TenantId,
    input: Record<string, unknown>,
    enqueue: PricingBootstrapEnqueue | undefined,
) -> Promise<ActionOnlyResult>:
    """
    Enqueues a pricing-bootstrap job to scrape the tenant's website. Reads website URL from onboarding state. Refuses politely if URL missing or enqueue function unavailable.

    Postconditions:
      - Job enqueued if websiteUrl exists in onboarding step 3 and enqueue function provided
      - Returns error summary if websiteUrl missing, enqueue undefined, or enqueue throws

    Errors:
      - missing_website_url (ActionOnlyResult with error summary): Onboarding state does not contain websiteUrl in step 3
      - enqueue_unavailable (ActionOnlyResult with error summary (production-only message)): enqueue parameter is undefined
      - enqueue_failure (ActionOnlyResult with error summary containing exception message): enqueue function throws

    Side effects: Reads onboarding state from persistence, Enqueues pricing-bootstrap job when conditions met, Logs error on enqueue failure
    Idempotent: no
    """
    ...

async def runProposalTool(
    tenantId: TenantId,
    name: string,
    input: Record<string, unknown>,
    proposerRole: OperatorRole,
) -> Promise<ProposalResult>:
    """
    Executes proposal tools (propose_tenant_policy) that queue hypervisor-gated actions. Returns ProposalResult with summary and actionId.

    Postconditions:
      - Returns actionId=null and error summary for unknown tools or failed proposals
      - Returns actionId and summary for successful proposals

    Errors:
      - unknown_proposal_tool (ProposalResult with null actionId and error summary): name is not recognized

    Side effects: Creates action in persistence layer (even when rejected, for audit trail)
    Idempotent: no
    """
    ...

async def proposeTenantPolicy(
    tenantId: TenantId,
    input: Record<string, unknown>,
    proposerRole: OperatorRole,
) -> Promise<ProposalResult>:
    """
    Queues a set_tenant_policy action through the hypervisor. Gates on operator role (owner-only via canProposePolicyChanges). Even rejected proposals are persisted for audit trail with disposition='rejected'.

    Postconditions:
      - Returns actionId=null if proposerRole lacks policy-change authority
      - Returns actionId=null if key or value missing
      - Action persisted with disposition='rejected' if hypervisor rejects
      - Action persisted with disposition='pending' if hypervisor queues
      - Confidence is always 1.0 (operator-initiated, not agent guess)

    Errors:
      - insufficient_authority (ProposalResult with null actionId and authority error summary): canProposePolicyChanges(proposerRole) returns false
      - missing_key_or_value (ProposalResult with null actionId and validation error summary): input.key or input.value is missing/invalid
      - hypervisor_rejection (ProposalResult with actionId (rejected) and rejection reason summary): decideWithPolicies returns decision.kind='reject'

    Side effects: Checks operator authority via canProposePolicyChanges, Classifies action via hypervisor/classifyAction, Gets current phase via hypervisor/getCurrentPhase, Decides with policies via hypervisor/decideWithPolicies, Creates action in persistence
    Idempotent: no
    """
    ...

def readString(
    value: unknown,
) -> string | null:
    """
    Safely extracts string from unknown value. Returns null for non-strings.

    Postconditions:
      - Returns value if typeof value === 'string'
      - Returns null otherwise

    Side effects: none
    Idempotent: yes
    """
    ...

def readNumber(
    value: unknown,
) -> number | null:
    """
    Safely extracts finite number from unknown value. Returns null for non-numbers or non-finite values.

    Postconditions:
      - Returns value if typeof value === 'number' and Number.isFinite(value)
      - Returns null otherwise

    Side effects: none
    Idempotent: yes
    """
    ...

def readObject(
    value: unknown,
) -> Record<string, unknown> | null:
    """
    Safely extracts plain object from unknown value. Returns null for non-objects, arrays, or null.

    Postconditions:
      - Returns value if typeof value === 'object' and value is not null and not an array
      - Returns null otherwise

    Side effects: none
    Idempotent: yes
    """
    ...

def readStringArray(
    value: unknown,
) -> readonly string[] | null:
    """
    Safely extracts array of strings from unknown value. Filters out non-string items. Returns null for non-arrays or empty results.

    Postconditions:
      - Returns array of string items if value is array containing at least one string
      - Returns null if value is not array or contains no strings

    Side effects: none
    Idempotent: yes
    """
    ...

def readDate(
    value: unknown,
) -> Date | null:
    """
    Safely parses ISO 8601 string to Date. Returns null for non-strings or invalid dates.

    Postconditions:
      - Returns Date if value is string and new Date(value) produces valid date
      - Returns null otherwise

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['RunOperatorTurnArgs', 'RunOperatorTurnResult', 'CustomerCandidate', 'RenderedView', 'ProposalResult', 'ActionOnlyResult', 'AgentTool', 'loadOperatorPrompt', 'runOperatorTurn', 'propagated exception', 'runTool', "error object: {error: 'unknown tool: <name>'}", "error object: {error: 'customerId is required'}", 'findCustomerByQuery', 'runRenderingTool', 'RenderedView with null payload and error summary', 'findEligibleOperators', 'serializeCustomerProfile', 'runActionOnlyTool', 'ActionOnlyResult with error summary', 'refreshPricingScrape', 'ActionOnlyResult with error summary (production-only message)', 'ActionOnlyResult with error summary containing exception message', 'runProposalTool', 'ProposalResult with null actionId and error summary', 'proposeTenantPolicy', 'ProposalResult with null actionId and authority error summary', 'ProposalResult with null actionId and validation error summary', 'ProposalResult with actionId (rejected) and rejection reason summary', 'readString', 'readNumber', 'readObject', 'readStringArray', 'readDate']
