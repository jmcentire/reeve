# === Simulation Types (src_simulation_types) v1 ===
#  Dependencies: ../domain/types.js, ../agents/runtime.js, ../persistence/actions.js
# TypeScript type definitions for the world-simulation harness that drives reeve through synthesized scenarios. Defines personas (Customer, Regulator, Worker, Adversary) that interact with reeve via real interfaces (webhooks, agent runs, outbound shipper, audit log queries), plus the scenario structure, steps, assertions, and transcript/report types. The simulation validates the whole stack under realistic-shaped load by asserting invariants over the resulting event log and database state.

# Module invariants:
#   - Each scenario operates on one tenant. Cross-tenant scenarios not supported (v0 limitation).
#   - Personas today return scripted actions; LLM-driven personas deferred to v0.6+
#   - Scenarios advance step-by-step with no wall-clock simulation
#   - SimulationStep is a discriminated union with 'kind' as the discriminator field
#   - PersonaKind is limited to: 'customer', 'worker', 'regulator', 'adversary'
#   - All fields in the type definitions are readonly (immutable)
#   - Worker dispositions are limited to: 'approved', 'edited', 'rejected'

class SimulationWorld:
    """World state available to personas and assertions during a scenario. The setUp phase populates this; subsequent steps read and mutate it through reeve's actual interfaces."""
    tenantId: TenantId                       # required, Tenant identifier for the scenario
    tenantName: string                       # required, Human-readable tenant name
    operatorId: OperatorId                   # required, The principal operator (tenant's owner). Personas that need to act as operator use this id.
    personas: ReadonlyMap<string, PersonaContext> # required, Personas registered to the scenario, keyed by persona id
    customerIds: ReadonlyMap<string, CustomerId> # required, Customer-id lookup by persona id. Personas that send messages are tied to a customer record.
    extras: Readonly<Record<string, unknown>> = None # optional, Scenario-specific extras the runner doesn't interpret — for cross-tenant scenarios, baseline counts, etc.

class PersonaContext:
    """Per-persona context. Pure data — the runtime separately holds the persona's logic (the function that produces actions)."""
    id: string                               # required, Unique persona identifier
    kind: PersonaKind                        # required, Type of persona: customer, worker, regulator, or adversary
    config: Readonly<Record<string, unknown>> # required, Persona-specific config: phone number for Customer, role for Worker, etc. The kind drives interpretation.

class PersonaKind(Enum):
    """Type discriminator for personas in simulation scenarios"""
    customer = "customer"
    worker = "worker"
    regulator = "regulator"
    adversary = "adversary"

class SimulationScenario:
    """A named sequence of steps + setup + teardown. Each step is a persona-driven action; the runner executes against reeve's real interfaces. Assertions run at the end."""
    id: string                               # required, Unique scenario identifier
    description: string                      # required, Human-readable scenario description
    setUp: (deps: ScenarioDeps) => Promise<SimulationWorld> # required, Setup function that initializes the simulation world
    steps: readonly SimulationStep[]         # required, Sequence of persona-driven actions to execute
    assertions: readonly SimulationAssertion[] # required, Checks over world state after scenario finishes

class ScenarioDeps:
    """Dependencies injected into scenario setup"""
    receptionistTransport: AgentTransport    # required, The receptionist transport used during the scenario. Tests pass ScriptedTransport; production-shaped runs pass AnthropicTransport.

SimulationStep = InboundSmsStep | InboundEmailStep | RunReceptionistStep | DecidePendingActionStep | WorkerReviewStep | ShipOutboundStep | RegulatorReadStep

class BaseStep:
    """Common fields for all simulation steps"""
    label: string                            # required, Operator-readable label for the transcript
    personaId: string                        # required, Identifier of the persona taking this step

class InboundSmsStep:
    """Inbound SMS message step. Calls ingestInboundSms with the message body."""
    kind: literal('inbound_sms')             # required, Step type discriminator
    label: string                            # required, Operator-readable label for the transcript
    personaId: string                        # required, Identifier of the persona taking this step
    body: string                             # required, SMS message body text

class InboundEmailStep:
    """Inbound email message step"""
    kind: literal('inbound_email')           # required, Step type discriminator
    label: string                            # required, Operator-readable label for the transcript
    personaId: string                        # required, Identifier of the persona taking this step
    subject: string                          # required, Email subject line
    body: string                             # required, Email message body text

class RunReceptionistStep:
    """Run the receptionist agent over the LAST inbound message from this persona. Produces a queued action proposal. The receptionist's transport returns the scripted reply."""
    kind: literal('run_receptionist')        # required, Step type discriminator
    label: string                            # required, Operator-readable label for the transcript
    personaId: string                        # required, Identifier of the persona taking this step
    loadTimeline: boolean = None             # optional, When true, loads conversation timeline (messages + calendar events) and passes as recentTimeline. Production-shape path for testing prompt injection. Default false.

class DecidePendingActionStep:
    """Worker decides on the next pending action attributed to this persona's customer. Disposition is approve/edit/reject."""
    kind: literal('review_queue_decide')     # required, Step type discriminator
    label: string                            # required, Operator-readable label for the transcript
    personaId: string                        # required, Identifier of the persona taking this step
    disposition: literal('approved') | literal('edited') | literal('rejected') # required, Decision outcome: approved, edited, or rejected
    payloadFinal: Readonly<Record<string, unknown>> = None # optional, Final payload for edited actions

class WorkerReviewStep:
    """Worker persona reviews the next pending action and decides based on the draft's content. Unlike review_queue_decide (scripted), the worker's decide function inspects the action and returns the disposition. Makes a persona 'active' rather than scripted."""
    kind: literal('worker_review_next_pending') # required, Step type discriminator
    label: string                            # required, Operator-readable label for the transcript
    personaId: string                        # required, Identifier of the persona taking this step
    decide: (action: Action) => Promise<WorkerDecision> | WorkerDecision # required, Decision function that runs against the next pending action and returns disposition + optional payloadFinal for edits

class WorkerDecision:
    """Result from a worker's decision function"""
    disposition: literal('approved') | literal('edited') | literal('rejected') # required, Decision outcome: approved, edited, or rejected
    payloadFinal: Readonly<Record<string, unknown>> = None # optional, Final payload for edited actions
    rationale: string = None                 # optional, Operator-readable rationale that lands in the transcript so a reader can see why each decision went the way it did

class ShipOutboundStep:
    """Drives the outbound shipper one cycle. No persona-specific behavior; the step is recorded in the transcript so the report shows when the shipper ran."""
    kind: literal('ship_outbound')           # required, Step type discriminator
    label: string                            # required, Operator-readable label for the transcript
    personaId: string                        # required, Identifier of the persona taking this step

class RegulatorReadStep:
    """Regulator persona reads the audit log via the events.tenant_summary projection. Result is captured in the transcript for review and for the regulator's later-step decisions."""
    kind: literal('regulator_read')          # required, Step type discriminator
    label: string                            # required, Operator-readable label for the transcript
    personaId: string                        # required, Identifier of the persona taking this step
    projection: string                       # required, Name of the projection to query (e.g., 'events.tenant_summary')
    args: Readonly<Record<string, unknown>> = None # optional, Optional arguments for the projection query

class SimulationAssertion:
    """A named check over the world state after the scenario finishes. Failed assertions surface in the report; integration tests use them as their oracles."""
    description: string                      # required, Human-readable description of what this assertion checks
    check: (world: SimulationWorld) => Promise<AssertionResult> # required, Async function that validates world state and returns pass/fail result

class AssertionResult:
    """Result of running an assertion check"""
    passed: boolean                          # required, Whether the assertion passed
    detail: string                           # required, Additional detail about the assertion result

class TranscriptEntry:
    """Runtime log entry of what the runner did at each step. Surfaces in the report; persona-driven debugging starts here."""
    stepIndex: number                        # required, Index of this step in the scenario
    label: string                            # required, Operator-readable label from the step
    personaId: string                        # required, Identifier of the persona that took this step
    kind: SimulationStep['kind']             # required, Type of step that was executed
    outcome: string                          # required, Human-readable outcome of the step execution
    observations: Readonly<Record<string, unknown>> # required, Additional structured observations from the step execution

class SimulationReport:
    """Complete report of a scenario run, including transcript and assertion results"""
    scenarioId: string                       # required, Identifier of the scenario that was run
    description: string                      # required, Human-readable scenario description
    transcript: readonly TranscriptEntry[]   # required, Ordered log of all steps executed
    assertions: readonly NamedAssertionResult[] # required, Results of all assertion checks
    passed: boolean                          # required, Overall pass/fail status: true if all assertions passed

class NamedAssertionResult:
    """AssertionResult with the assertion description attached"""
    description: string                      # required, Human-readable description of what this assertion checks
    passed: boolean                          # required, Whether the assertion passed
    detail: string                           # required, Additional detail about the assertion result

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['SimulationWorld', 'PersonaContext', 'PersonaKind', 'SimulationScenario', 'ScenarioDeps', 'SimulationStep', 'BaseStep', 'InboundSmsStep', 'InboundEmailStep', 'RunReceptionistStep', 'DecidePendingActionStep', 'WorkerReviewStep', 'WorkerDecision', 'ShipOutboundStep', 'RegulatorReadStep', 'SimulationAssertion', 'AssertionResult', 'TranscriptEntry', 'SimulationReport', 'NamedAssertionResult']
