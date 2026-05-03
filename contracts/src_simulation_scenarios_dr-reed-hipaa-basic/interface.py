# === Dr Reed HIPAA Basic Simulation Scenario (src_simulation_scenarios_dr-reed-hipaa-basic) v1 ===
#  Dependencies: ../../agents/runtime.js, ../../compliance/hipaa.js, ../../compliance/tcpa.js, ../../domain/types.js, ../../persistence/customer-phones.js, ../../persistence/events.js, ../../persistence/operators.js, ../../persistence/tenant-compliance.js, ../../persistence/tenants.js, ../runner.js, ../types.js
# HIPAA compliance simulation scenario for a solo therapy practice. Exercises layered defenses including receptionist agent inbound flow, hypervisor classification, HIPAA PHI blocking at ship-time, TCPA consent management, and audit logging. Implements a deterministic transport that returns scripted responses to test four message flows: clean reschedule (approved/shipped), PHI-laden message (rejected by HIPAA gate), STOP keyword (consent revocation), and post-revocation message (rejected by TCPA gate).

# Module invariants:
#   - DR_REED_PHONE constant is '+15551110000'
#   - PERSONA_PATIENT constant is 'patient_a'
#   - All toolUse calls return fixed usage metrics: inputTokens=80, outputTokens=30
#   - HipaaScenarioTransport responses are deterministic based on lowercase text matching
#   - Scenario ID is always 'dr-reed-hipaa-basic'
#   - Tenant timezone is always 'America/Los_Angeles'
#   - Both HIPAA_COMPONENT_ID and TCPA_COMPONENT_ID are activated during setUp
#   - Scenario contains exactly 4 assertion checks covering: clean ship, HIPAA rejection, consent revocation, TCPA rejection
#   - PHI-laden responses intentionally contain clinical terms to test ship-time gates
#   - Unrecognized messages always result in flag_for_human_review tool call

class HipaaScenarioTransport:
    """Deterministic agent transport that returns scripted tool calls based on inbound message patterns. Used for testing HIPAA and TCPA compliance gates without LLM variability."""
    pass

class AgentTurnResult:
    """Result object from agent transport run containing tool uses, text, stop reason, and usage metrics"""
    toolUses: Array<{toolName: string; input: Record<string, unknown>}> # required, Array of tool invocations
    text: string | null                      # required, Optional text response
    stopReason: string                       # required, Reason the agent stopped (e.g., 'tool_use')
    usage: {inputTokens: number; outputTokens: number} # required, Token usage metrics

_PatientCustomerId = primitive  # Type alias for CustomerId used to suppress unused-export hints

_OperatorIdAlias = primitive  # Type alias for OperatorId used to suppress unused-export hints

def toolUse(
    toolName: string,
    input: Record<string, unknown>,
) -> AgentTurnResult:
    """
    Constructs an AgentTurnResult object representing a single tool invocation with fixed token usage metrics.

    Postconditions:
      - Returns an AgentTurnResult with a single toolUse entry
      - text field is always null
      - stopReason is always 'tool_use'
      - usage always reports inputTokens=80 and outputTokens=30

    Side effects: none
    Idempotent: yes
    """
    ...

def buildDrReedHipaaBasic() -> { scenario: SimulationScenario; receptionistTransport: AgentTransport; }:
    """
    Factory function that returns a fresh scenario instance paired with its scripted HipaaScenarioTransport, ready for simulation execution.

    Postconditions:
      - Returns a new HipaaScenarioTransport instance
      - Returns the drReedHipaaBasicScenario object
      - Both objects are ready for use with runScenario

    Side effects: none
    Idempotent: yes
    """
    ...

async def HipaaScenarioTransport.run(
    args: AgentTurnArgs,
) -> Promise<AgentTurnResult>:
    """
    Deterministic agent transport that returns scripted tool calls based on inbound message content. Returns 'propose_sms_reply' for recognized patterns (reschedule, PHI-laden clinical terms, time confirmation) or 'flag_for_human_review' for unrecognized content. PHI-laden responses intentionally contain clinical terms to test ship-time HIPAA gates.

    Preconditions:
      - args.userText must be defined

    Postconditions:
      - Returns propose_sms_reply to DR_REED_PHONE if userText contains 'reschedule'
      - Returns propose_sms_reply with PHI content if userText contains 'panic', 'zoloft', or 'anxiety'
      - Returns propose_sms_reply with confirmation if userText contains 'tuesday at 2'
      - Returns flag_for_human_review for unrecognized content
      - All responses use DR_REED_PHONE as 'to' address
      - All tool calls have fixed usage metrics (inputTokens=80, outputTokens=30)

    Side effects: none
    Idempotent: yes
    """
    ...

async def drReedHipaaBasicScenario.setUp() -> Promise<{ tenantId: string; tenantName: string; operatorId: string; personas: Map; customerIds: Map; }>:
    """
    Initializes the simulation world by creating a HIPAA/TCPA-enabled tenant, operator, and patient customer. Pre-creates customer phone associations and configures personas for the four-step message flow.

    Postconditions:
      - Creates a new tenant with active status and America/Los_Angeles timezone
      - Activates HIPAA_COMPONENT_ID for the tenant
      - Activates TCPA_COMPONENT_ID for the tenant
      - Creates an operator with 'Dr. Reed' displayName
      - Creates or finds customer for DR_REED_PHONE (+15551110000)
      - Attaches DR_REED_PHONE to the customer
      - Returns SimulationWorld with tenantId, operatorId, personas Map, and customerIds Map
      - Persona PERSONA_PATIENT ('patient_a') is configured with phoneE164=DR_REED_PHONE

    Errors:
      - DatabaseError (DatabaseError): Database operations fail (tenant, operator, or customer creation)

    Side effects: Creates database records in tenants table, Creates database records in operators table, Creates database records in customers table, Creates database records in customer_phones table, Creates database records in tenant_compliance table
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['HipaaScenarioTransport', 'AgentTurnResult', 'toolUse', 'buildDrReedHipaaBasic', 'DatabaseError']
