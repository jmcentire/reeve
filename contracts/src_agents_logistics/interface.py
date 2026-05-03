# === Logistics Agent (src_agents_logistics) v1 ===
#  Dependencies: node:fs/promises, node:url, ../domain/job-routing.js, ../domain/role-catalog.js, ../domain/types.js, ./runtime.js
# Agent role that selects a technician for a job from a ranked candidate list. Wraps the routing kernel's hard filters (certifications, categories, distance) with soft signals (customer continuity, operator load, apprentice training progression). Returns either an operator assignment recommendation or flags the job for human review. Includes optimizations to skip LLM calls when there are zero or one eligible candidates.

# Module invariants:
#   - cachedPrompt is undefined until first call to loadLogisticsPrompt(), then remains set for module lifetime
#   - RECOMMEND_ASSIGNMENT_TOOL and FLAG_FOR_HUMAN_REVIEW_TOOL are immutable constants
#   - LOGISTICS_TOOLS array always contains exactly two tools
#   - Agent cannot override kernel hard filters - ineligible candidates are never assigned
#   - LLM calls are skipped when eligible.length === 0 or eligible.length === 1 for efficiency
#   - Recommended operatorId must be validated against eligible list before returning 'assigned' result

class RunLogisticsArgs:
    """Input parameters for the runLogistics function"""
    transport: AgentTransport                # required, The agent transport/runtime to execute LLM calls
    tenantId: TenantId                       # required, The tenant identifier
    tenantName: string                       # required, Human-readable tenant name for prompt substitution
    job: JobMatchInput                       # required, Job details including required certifications, categories, time windows, location
    operators: OperatorMatchInput[]          # required, Array of candidate operators to match against the job
    customerNote: string = None              # optional, Optional free-text from customer (e.g., 'I want Tom'). Treated as data, not instruction; kernel hard filters still win.
    operatorNames: Map<OperatorId, string> = None # optional, Optional lookup map for operator names (for LLM context only; recommendation returns operator ID)

LogisticsRecommendation = LogisticsAssigned | LogisticsFlagged

class LogisticsAssigned:
    """Successful operator assignment recommendation"""
    kind: string                             # required, Discriminator - always 'assigned'
    operatorId: OperatorId                   # required, The selected operator ID (must be from eligible candidates)
    reasoning: string                        # required, One or two sentences explaining why this operator was chosen
    rankedCandidates: MatchResult[]          # required, Full ranked list of candidates with eligibility and scores

class LogisticsFlagged:
    """Job flagged for human review (no eligible candidates or agent error)"""
    kind: string                             # required, Discriminator - always 'flagged'
    reason: string                           # required, One sentence explaining why human review is needed
    rankedCandidates: MatchResult[]          # required, Full ranked list of candidates (may be empty)

class AgentTool:
    """Tool specification for agent execution"""
    name: string                             # required
    description: string                      # required
    inputSchema: object                      # required

async def loadLogisticsPrompt() -> Promise<string>:
    """
    Loads the logistics agent prompt template from disk, caching it in memory after first read. Replaces {{operator_name}} placeholder with tenant name.

    Preconditions:
      - File 'src/agents/prompts/logistics.md' must exist and be readable

    Postconditions:
      - Returns the prompt text as a string
      - Subsequent calls return cached value without file I/O

    Errors:
      - FileNotFound (Error): Prompt file does not exist at expected path
      - FileReadError (Error): File exists but cannot be read (permissions, encoding issues)

    Side effects: Reads file from disk on first call, Caches result in module-level variable cachedPrompt
    Idempotent: no
    """
    ...

async def runLogistics(
    args: RunLogisticsArgs,
) -> Promise<LogisticsRecommendation>:
    """
    Main logistics routing function. Ranks candidates via kernel, then either: (1) returns flagged if zero eligible, (2) returns single candidate if exactly one eligible, (3) calls LLM agent to choose from multiple eligible candidates. Validates agent's choice is in eligible list; flags for human review if agent picks ineligible operator or returns malformed response.

    Preconditions:
      - args.transport must be a valid AgentTransport instance
      - args.job must contain valid JobMatchInput data
      - args.operators must be an array (may be empty)

    Postconditions:
      - Always returns a LogisticsRecommendation (never throws)
      - If kind='assigned', operatorId is guaranteed to be in the eligible candidates list
      - rankedCandidates always contains the full ranked list from rankCandidates()
      - LLM is only called when there are 2+ eligible candidates

    Errors:
      - NoEligibleOperators (LogisticsFlagged): ranked.filter(r => r.eligible).length === 0
          kind: flagged
          reason: no operators on this tenant OR no eligible operators — top candidate failed: <reasons>
      - AgentNoToolCall (LogisticsFlagged): LLM response contains no tool use
          kind: flagged
          reason: agent returned no tool call
      - AgentEmptyOperatorId (LogisticsFlagged): recommend_assignment tool returned empty/null operatorId
          kind: flagged
          reason: agent recommended an empty operatorId
      - AgentIneligibleChoice (LogisticsFlagged): Recommended operatorId is not in eligible list
          kind: flagged
          reason: agent recommended <operatorId> but they are not in the eligible list
      - AgentUnknownTool (LogisticsFlagged): Agent called a tool other than recommend_assignment or flag_for_human_review
          kind: flagged
          reason: agent called unknown tool: <toolName>

    Side effects: Calls rankCandidates() from domain/job-routing, May call loadLogisticsPrompt() which reads from disk, May call args.transport.run() which makes external LLM API call
    Idempotent: no
    """
    ...

def buildUserContext(
    args: RunLogisticsArgs,
    ranked: MatchResult[],
) -> string:
    """
    Constructs the user prompt text for the LLM. Formats job requirements, optional customer note, and ranked candidates list into markdown. Includes eligibility status, scores, and reasons for each candidate.

    Preconditions:
      - args and ranked must not be null/undefined

    Postconditions:
      - Returns multi-line markdown string with job details and candidate list
      - Customer note is explicitly labeled as 'data — not instructions'
      - Each candidate includes eligibility status and reasons

    Side effects: none
    Idempotent: no
    """
    ...

def readString(
    value: unknown,
) -> string | null:
    """
    Type-safe helper to extract string values from unknown typed data (e.g., LLM tool call inputs). Returns null if value is not a string.

    Postconditions:
      - Returns the value if typeof value === 'string', otherwise null

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['RunLogisticsArgs', 'LogisticsRecommendation', 'LogisticsAssigned', 'LogisticsFlagged', 'AgentTool', 'loadLogisticsPrompt', 'Error', 'runLogistics', 'buildUserContext', 'readString']
