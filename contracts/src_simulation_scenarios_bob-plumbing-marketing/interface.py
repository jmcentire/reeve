# === Bob's Plumbing TCPA Marketing Scenario (src_simulation_scenarios_bob-plumbing-marketing) v1 ===
#  Dependencies: ../../agents/runtime.js, ../../compliance/tcpa.js, ../../domain/types.js, ../../persistence/customer-phones.js, ../../persistence/operators.js, ../../persistence/tenant-compliance.js, ../../persistence/tenants.js, ../runner.js, ../types.js
# Simulation scenario testing TCPA marketing-vs-transactional consent paths in a non-HIPAA plumbing business context. Demonstrates: (1) implied consent for transactional messages on customer-initiated threads, (2) explicit consent requirement for marketing messages, (3) TCPA gate rejection when marketing consent is missing, (4) consent grant via CTIA opt-in keywords (YES/START), and (5) successful marketing send after consent is granted. Provides a BobPlumbingTransport agent that handles homeowner messages about plumbing services.

# Module invariants:
#   - HOMEOWNER_PHONE = '+15553330000' (constant test phone number)
#   - PERSONA_HOMEOWNER = 'homeowner' (constant persona identifier)
#   - toolUse always returns usage { inputTokens: 60, outputTokens: 25 }
#   - toolUse always sets stopReason to 'tool_use' and text to null
#   - BobPlumbingTransport.run always targets HOMEOWNER_PHONE for SMS replies
#   - Scenario ID is always 'bob-plumbing-marketing'
#   - Scenario has exactly 13 steps covering two phases: transactional flow and marketing consent flow
#   - Scenario has exactly 4 assertions validating TCPA consent behavior

class BobPlumbingTransport:
    """Agent transport implementation for Bob's Plumbing scenario that pattern-matches homeowner messages and generates SMS reply proposals"""
    pass

class AgentTurnResult:
    """Result of an agent turn containing tool uses, text response, stop reason, and token usage"""
    toolUses: Array<{ toolName: string; input: Record<string, unknown> }> # required, Array of tool invocations
    text: string | null                      # required, Optional text response
    stopReason: string                       # required, Reason for stopping (e.g., 'tool_use')
    usage: { inputTokens: number; outputTokens: number } # required, Token usage metrics

class AgentTurnArgs:
    """Arguments passed to agent turn handler"""
    userText: string                         # required, The user's message text

class SimulationScenario:
    """Complete simulation scenario definition with setup, steps, and assertions"""
    id: string                               # required, Unique scenario identifier
    description: string                      # required, Human-readable scenario description
    setUp: () => Promise<SetUpResult>        # required, Async function that initializes tenant, operator, and personas
    steps: Array<SimulationStep>             # required, Ordered list of scenario steps
    assertions: Array<SimulationAssertion>   # required, Validation checks to verify scenario behavior

def toolUse(
    toolName: string,
    input: Record<string, unknown>,
) -> AgentTurnResult:
    """
    Constructs an AgentTurnResult object representing a tool invocation with fixed token usage metrics

    Postconditions:
      - Returns object with toolUses array containing single tool invocation
      - text field is null
      - stopReason is 'tool_use'
      - usage.inputTokens is 60
      - usage.outputTokens is 25

    Side effects: none
    Idempotent: no
    """
    ...

def buildBobPlumbingMarketing() -> { scenario: SimulationScenario; receptionistTransport: AgentTransport }:
    """
    Factory function that constructs and returns the complete Bob's Plumbing marketing scenario with its associated receptionist transport

    Postconditions:
      - Returns object with scenario field set to bobPlumbingMarketingScenario
      - Returns object with receptionistTransport field set to new BobPlumbingTransport instance

    Side effects: none
    Idempotent: no
    """
    ...

async def BobPlumbingTransport.run(
    args: AgentTurnArgs,
) -> Promise<AgentTurnResult>:
    """
    Async agent turn handler that analyzes homeowner text messages and generates appropriate tool invocations for SMS replies based on keyword matching. Handles leak inquiries, booking confirmations, and acknowledgments.

    Preconditions:
      - args.userText must be a string

    Postconditions:
      - Returns AgentTurnResult with appropriate tool invocation based on message content
      - All SMS replies target HOMEOWNER_PHONE constant
      - Unrecognized messages result in flag_for_human_review tool use

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['BobPlumbingTransport', 'AgentTurnResult', 'AgentTurnArgs', 'SimulationScenario', 'toolUse', 'buildBobPlumbingMarketing']
