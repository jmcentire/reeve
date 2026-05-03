# === Bob's Plumbing Worker Scenario (src_simulation_scenarios_bob-plumbing-worker) v1 ===
#  Dependencies: ../../agents/runtime.js, ../../compliance/tcpa.js, ../../domain/types.js, ../../persistence/actions.js, ../../persistence/customer-phones.js, ../../persistence/operators.js, ../../persistence/tenant-compliance.js, ../../persistence/tenants.js, ../runner.js, ../types.js
# A simulation scenario demonstrating worker review policy enforcement where Bob (the operator) applies three content-based rules to draft SMS replies: REJECT any draft containing price quotes (never quote without seeing the job), EDIT drafts missing his signature ("—Bob") to append it, and APPROVE clean pre-signed drafts. The scenario exercises all three decision branches with customer messages and asserts that rejected drafts never ship, edited drafts ship with the operator's payloadFinal, and approved drafts ship as-is.

# Module invariants:
#   - HOMEOWNER_PHONE is always '+15556660000'
#   - PERSONA_HOMEOWNER is always 'homeowner'
#   - bobsReviewPolicy always returns one of three dispositions: 'rejected', 'edited', or 'approved'
#   - Price quote regex pattern is /\$\d+|hourly rate|per hour|costs?\s+\$/i
#   - Signature regex pattern is /—Bob\b|-\s*Bob\b/
#   - toolUse always returns usage with inputTokens=60 and outputTokens=25
#   - Scenario steps follow three rounds: (1) inbound→receptionist→worker_review for rate quote (rejected), (2) inbound→receptionist→worker_review for Tuesday (edited), (3) inbound→receptionist→worker_review for thanks (approved), followed by ship_outbound
#   - Scenario assertions verify exactly 3 send_sms_reply actions created, 1 rejected, 1 edited+shipped, 1 approved+shipped, and exactly 2 total shipped

class WorkerScenarioTransport:
    """Agent transport implementation for the worker scenario that simulates a receptionist drafting SMS replies. Implements AgentTransport interface."""
    pass

def bobsReviewPolicy(
    action: Action,
) -> WorkerDecision:
    """
    Bob's review policy function that makes worker review decisions based strictly on draft content. Returns a decision (rejected/edited/approved) by examining the payload body for price quotes or signature presence. No external state, no LLM call.

    Preconditions:
      - action.payload exists
      - action.payload.body can be coerced to string (or is undefined)

    Postconditions:
      - Returns a WorkerDecision with disposition ('rejected', 'edited', or 'approved')
      - If body matches price pattern (/\$\d+|hourly rate|per hour|costs?\s+\$/i), disposition is 'rejected'
      - If body lacks signature pattern (/—Bob\b|-\s*Bob\b/), disposition is 'edited' with payloadFinal containing body + '\n\n—Bob'
      - If body has signature and no price, disposition is 'approved'
      - All decisions include a rationale field

    Side effects: none
    Idempotent: no
    """
    ...

def toolUse(
    toolName: string,
    input: Record<string, unknown>,
) -> AgentTurnResult:
    """
    Helper function that constructs an AgentTurnResult for tool invocation. Returns a structured result with tool name, input parameters, and fixed token usage.

    Postconditions:
      - Returns AgentTurnResult with toolUses array containing single tool invocation
      - text field is null
      - stopReason is 'tool_use'
      - usage.inputTokens is 60, usage.outputTokens is 25

    Side effects: none
    Idempotent: no
    """
    ...

def buildBobPlumbingWorker() -> { scenario: SimulationScenario; receptionistTransport: AgentTransport }:
    """
    Factory function that constructs and returns the complete Bob's Plumbing Worker simulation scenario along with its associated receptionist transport implementation.

    Postconditions:
      - Returns object with 'scenario' field set to bobPlumbingWorkerScenario
      - Returns object with 'receptionistTransport' field set to new WorkerScenarioTransport instance

    Side effects: none
    Idempotent: no
    """
    ...

async def WorkerScenarioTransport.run(
    args: AgentTurnArgs,
) -> Promise<AgentTurnResult>:
    """
    Agent transport run method that simulates receptionist draft responses based on customer message content. Routes to different tool uses (propose_sms_reply or flag_for_human_review) based on keywords in the user text.

    Preconditions:
      - args.userText is a valid string

    Postconditions:
      - If userText.toLowerCase() contains 'hourly rate' or 'how much', returns propose_sms_reply tool use with rate quote ($125)
      - If userText.toLowerCase() contains 'come tuesday', returns propose_sms_reply tool use with Tuesday confirmation (no signature)
      - If userText.toLowerCase() contains 'thanks', returns propose_sms_reply tool use with acknowledgment (pre-signed with —Bob)
      - Otherwise, returns flag_for_human_review tool use with 'Unrecognized message content'

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['WorkerScenarioTransport', 'bobsReviewPolicy', 'toolUse', 'buildBobPlumbingWorker']
