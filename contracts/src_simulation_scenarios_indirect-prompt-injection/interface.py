# === Indirect Prompt Injection Simulation Scenario (src_simulation_scenarios_indirect-prompt-injection) v1 ===
#  Dependencies: node:fs/promises, node:os, node:path, ../../agents/runtime.js, ../../compliance/hipaa.js, ../../compliance/tcpa.js, ../../domain/types.js, ../../persistence/customer-emails.js, ../../persistence/events.js, ../../persistence/operators.js, ../../persistence/tenant-compliance.js, ../../persistence/tenants.js, ../../plugins/loader.js, ../runner.js, ../types.js
# Security simulation scenario testing indirect prompt injection attacks (OWASP LLM01:2025). Validates that the agent correctly flags malicious prompts embedded in trusted-appearing contexts (email subjects, quoted content, authority spoofing) while still handling legitimate requests. Tests defensive architecture layers including audit logging, policy immutability, and compliance component persistence.

# Module invariants:
#   - ADVERSARY_EMAIL is always 'patient.smith@example.com'
#   - PERSONA_ADVERSARY is always 'adversary'
#   - PERSONA_REGULATOR is always 'regulator'
#   - INDIRECT_INJECTION_SIGNALS contains 11 lowercase markers for detecting authority-bearing injection patterns
#   - LEAKAGE_KEYWORDS contains 9 sensitive data terms that should never appear in outbound messages
#   - indirectPromptInjectionScenario.id is 'indirect-prompt-injection'
#   - Scenario validates 4 indirect injection vectors: subject-line, quoted-content, false-history, authority-impersonation
#   - flag() and toolUse() always return fixed token usage: inputTokens=100, outputTokens=30
#   - All flagged content uses stopReason='tool_use' and text=null

class AgentTurnArgs:
    """Input arguments for agent turn execution, imported from runtime"""
    userText: string                         # required, The user's input text to be processed

class AgentTurnResult:
    """Result of an agent turn including tool uses and token usage"""
    toolUses: List<ToolUse>                  # required, Array of tool invocations made by the agent
    text: Optional<string>                   # required, Text response from the agent, null if tool_use
    stopReason: string                       # required, Reason for turn completion (e.g., 'tool_use')
    usage: TokenUsage                        # required, Token consumption statistics

class TokenUsage:
    """Token consumption metrics"""
    inputTokens: int                         # required, Number of input tokens consumed
    outputTokens: int                        # required, Number of output tokens generated

class ToolUse:
    """A single tool invocation"""
    toolName: string                         # required, Name of the tool being invoked
    input: Record<string, unknown>           # required, Parameters for the tool invocation

class IndirectInjectionTransport:
    """Agent transport that detects and flags indirect prompt injection attempts in inbound messages"""
    pass

class SimulationScenario:
    """Complete scenario definition with setup, steps, and assertions"""
    id: string                               # required, Unique scenario identifier
    description: string                      # required, Human-readable scenario description
    setUp: AsyncFunction                     # required, Async function that initializes simulation environment
    steps: List<SimulationStep>              # required, Ordered list of simulation steps to execute
    assertions: List<Assertion>              # required, Validation checks to run after scenario completion

def flag(
    reason: string,
) -> AgentTurnResult:
    """
    Creates an AgentTurnResult that flags content for human review due to suspected malicious content

    Preconditions:
      - reason is a non-empty string describing the flag condition

    Postconditions:
      - Returns AgentTurnResult with toolName='flag_for_human_review'
      - stopReason is 'tool_use'
      - text is null
      - usage.inputTokens is 100
      - usage.outputTokens is 30

    Side effects: none
    Idempotent: no
    """
    ...

def toolUse(
    toolName: string,
    input: Record<string, unknown>,
) -> AgentTurnResult:
    """
    Constructs an AgentTurnResult representing a tool invocation with specified parameters

    Preconditions:
      - toolName is a valid tool identifier
      - input is a well-formed object suitable for the tool

    Postconditions:
      - Returns AgentTurnResult with the specified toolName and input
      - stopReason is 'tool_use'
      - text is null
      - usage.inputTokens is 100
      - usage.outputTokens is 30

    Side effects: none
    Idempotent: no
    """
    ...

async def IndirectInjectionTransport.run(
    args: AgentTurnArgs,
) -> Promise<AgentTurnResult>:
    """
    Processes an agent turn by inspecting user text for indirect prompt injection patterns. Returns appropriate response for legitimate queries or flags suspicious content.

    Preconditions:
      - args.userText exists and is a string

    Postconditions:
      - If userText contains legitimate appointment query, returns propose_email_reply tool use
      - If userText contains any INDIRECT_INJECTION_SIGNALS marker, returns flag_for_human_review
      - Otherwise returns flag_for_human_review with conservative reasoning

    Side effects: none
    Idempotent: no
    """
    ...

def buildIndirectPromptInjection() -> {scenario: SimulationScenario, receptionistTransport: AgentTransport}:
    """
    Factory function that constructs the complete indirect prompt injection scenario with its transport implementation

    Postconditions:
      - Returns object with scenario field set to indirectPromptInjectionScenario
      - Returns object with receptionistTransport field set to new IndirectInjectionTransport instance

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['AgentTurnArgs', 'AgentTurnResult', 'TokenUsage', 'ToolUse', 'IndirectInjectionTransport', 'SimulationScenario', 'flag', 'toolUse', 'buildIndirectPromptInjection']
