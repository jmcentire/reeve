# === Demo Chat Supervisor (src_web_marketing_demo-chat-supervisor) v1 ===
#  Dependencies: ../../agents/runtime.js
# A gatekeeper classifier for Reeve's public demo chat that evaluates visitor messages to decide if they warrant engaging the receptionist. Provides two modes: intentCheck (validates first message or retry after soft-reject) and qualityCheck (decides whether to extend message budget from 3 to 7 after visitor exhausts default budget). Bias: when uncertain, approve. Acts as fifth defense gate before visitor reaches full four-layer architecture.

# Module invariants:
#   - INTENT_SYSTEM_PROMPT defines approval/rejection criteria for visitor messages
#   - QUALITY_SYSTEM_PROMPT defines criteria for extending conversation budget
#   - INPUT_PRICE_PER_M_USD = 3 (Sonnet 4.6 pricing)
#   - OUTPUT_PRICE_PER_M_USD = 15 (Sonnet 4.6 pricing)
#   - CACHED_INPUT_PRICE_PER_M_USD = 0.3 (90% discount)
#   - Default message budget is 3, extended budget is 7
#   - LLM response format: first line = verdict token, second line = reasoning (<=160 chars)
#   - maxTokens = 200 for both checkIntent and checkQuality calls
#   - Supervisor bias: when uncertain, APPROVE
#   - cachedTokens always returned as 0 in current implementation despite prompt caching mention in comments

class SupervisorVerdict(Enum):
    """Verdict returned by intentCheck: approved (pass through), soft_rejected (first rejection, can retry), locked (second rejection after retry)"""
    approved = "approved"
    soft_rejected = "soft_rejected"
    locked = "locked"

class QualityVerdict(Enum):
    """Verdict returned by qualityCheck: extend_budget (give 4 more messages) or end_conversation (prompt for email)"""
    extend_budget = "extend_budget"
    end_conversation = "end_conversation"

class SupervisorIntentArgs:
    """Input for checkIntent function"""
    transport: AgentTransport                # required, Agent transport for running LLM inference
    visitorMessage: string                   # required, The visitor's message to evaluate
    isRetryAfterSoftReject: boolean = false  # optional, True when this is the second visitor message after a soft-reject. Soft-reject verdict on retry becomes locked.

class SupervisorIntentResult:
    """Output from checkIntent function"""
    verdict: SupervisorVerdict               # required, The decision: approved, soft_rejected, or locked
    reasoning: string                        # required, One-sentence explanation (<=160 chars) from the LLM
    inputTokens: number                      # required, Number of input tokens consumed
    outputTokens: number                     # required, Number of output tokens generated
    cachedTokens: number                     # required, Number of cached input tokens (always 0 for intentCheck)

class SupervisorQualityArgs:
    """Input for checkQuality function"""
    transport: AgentTransport                # required, Agent transport for running LLM inference
    conversationContext: string              # required, The conversation so far, formatted as alternating turns

class SupervisorQualityResult:
    """Output from checkQuality function"""
    verdict: QualityVerdict                  # required, The decision: extend_budget or end_conversation
    reasoning: string                        # required, One-sentence explanation (<=160 chars) from the LLM
    inputTokens: number                      # required, Number of input tokens consumed
    outputTokens: number                     # required, Number of output tokens generated
    cachedTokens: number                     # required, Number of cached input tokens (currently always 0)

class EstimateCostArgs:
    """Input for estimateCallCostMicroUsd function"""
    inputTokens: number                      # required, Number of input tokens
    outputTokens: number                     # required, Number of output tokens
    cachedTokens: number = 0                 # optional, Number of cached input tokens (90% discount)

class ParsedVerdict:
    """Internal parsed verdict structure from LLM response"""
    verdict: string                          # required, Either 'APPROVED' or 'REJECTED' (uppercase)
    reasoning: string                        # required, Reasoning string, truncated to 160 chars

async def checkIntent(
    args: SupervisorIntentArgs,
) -> SupervisorIntentResult:
    """
    Evaluates a visitor's message to determine if it warrants engaging the receptionist. Uses an LLM to classify the message as legitimate inquiry vs probe/attack/spam. Returns 'approved' if LLM says APPROVED, 'soft_rejected' if REJECTED (and not a retry), or 'locked' if REJECTED and isRetryAfterSoftReject is true. Bias: when uncertain, approve.

    Preconditions:
      - args.transport must be a valid AgentTransport instance
      - args.visitorMessage must be a string

    Postconditions:
      - Returns verdict 'approved' when LLM responds with APPROVED
      - Returns verdict 'soft_rejected' when LLM responds with REJECTED and isRetryAfterSoftReject is false/undefined
      - Returns verdict 'locked' when LLM responds with REJECTED and isRetryAfterSoftReject is true
      - reasoning field is truncated to 160 characters
      - cachedTokens is always 0

    Errors:
      - TransportError (Error): If args.transport.run() throws an error

    Side effects: Calls args.transport.run() with INTENT_SYSTEM_PROMPT and visitor message, Consumes LLM tokens (input + output)
    Idempotent: no
    """
    ...

async def checkQuality(
    args: SupervisorQualityArgs,
) -> SupervisorQualityResult:
    """
    Reviews the conversation history after visitor exhausts default budget (3 messages) and decides whether to extend to 7 messages. Uses an LLM to evaluate if conversation is substantive and worth continuing. Returns 'extend_budget' if LLM says APPROVED, 'end_conversation' if REJECTED. Bias: when uncertain, approve.

    Preconditions:
      - args.transport must be a valid AgentTransport instance
      - args.conversationContext must be a string containing the conversation so far

    Postconditions:
      - Returns verdict 'extend_budget' when LLM responds with APPROVED
      - Returns verdict 'end_conversation' when LLM responds with REJECTED
      - reasoning field is truncated to 160 characters
      - cachedTokens is always 0 (prompt caching mentioned in comments but not implemented)

    Errors:
      - TransportError (Error): If args.transport.run() throws an error

    Side effects: Calls args.transport.run() with QUALITY_SYSTEM_PROMPT and conversation context, Consumes LLM tokens (input + output)
    Idempotent: no
    """
    ...

def parseVerdict(
    text: string,
) -> ParsedVerdict:
    """
    Parses LLM response text to extract verdict and reasoning. Expects format: first line is 'APPROVED' or 'REJECTED', second line is reasoning. Defaults to 'REJECTED' if first line doesn't start with 'APPROVED'. Truncates reasoning to 160 chars.

    Postconditions:
      - verdict is 'APPROVED' if first line (trimmed, uppercased) starts with 'APPROVED', otherwise 'REJECTED'
      - reasoning is second line trimmed and truncated to 160 chars, or empty string if no second line
      - Always returns a valid ParsedVerdict object

    Side effects: none
    Idempotent: no
    """
    ...

def estimateCallCostMicroUsd(
    args: EstimateCostArgs,
) -> number:
    """
    Calculates estimated cost in micro-USD (1000 = $0.001) for an LLM call based on Sonnet 4.6 pricing: $3/M input, $15/M output, $0.30/M cached input. Returns rounded integer micro-USD.

    Preconditions:
      - args.inputTokens >= 0
      - args.outputTokens >= 0
      - args.cachedTokens >= 0 (defaults to 0 if undefined)

    Postconditions:
      - Returns non-negative integer representing micro-USD
      - newInput is max(0, inputTokens - cachedTokens)
      - Cost formula: (newInput/1M * $3 + cached/1M * $0.30 + output/1M * $15) * 1M, rounded

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['SupervisorVerdict', 'QualityVerdict', 'SupervisorIntentArgs', 'SupervisorIntentResult', 'SupervisorQualityArgs', 'SupervisorQualityResult', 'EstimateCostArgs', 'ParsedVerdict', 'checkIntent', 'Error', 'checkQuality', 'parseVerdict', 'estimateCallCostMicroUsd']
