# === Simulation Runner (src_simulation_runner) v1 ===
#  Dependencies: ../adapters/email/tenant-sender-interface.js, ../adapters/telephony/memory.js, ../agents/receptionist.js, ../domain/types.js, ../jobs/inbound-sms.js, ../jobs/outbound-action.js, ../observability/logger.js, ../persistence/actions.js, ../persistence/conversation-timeline.js, ../persistence/conversations.js, ../persistence/customer-emails.js, ../persistence/messages.js, ../persistence/tenant-context.js, ../plugins/projections/api.js, ./types.js
# Executes simulation scenarios step-by-step against reeve's real interfaces (ingestInboundSms, runReceptionist, decideAction, shipOutboundActions, readProjection) and produces a transcript with assertion results. The runner dispatches declarative scenario steps to production functions and captures outbound sends for inspection. Does NOT invent steps; scenarios are fully declarative.

# Module invariants:
#   - The runner does NOT invent steps; all steps are declarative from the scenario
#   - Assertion failures do not throw; they are captured in report.assertions with passed=false
#   - Step execution errors are caught, logged, and recorded as transcript entries with outcome='error'
#   - Each step produces exactly one transcript entry
#   - lastInboundByPersona map is keyed by personaId and tracks the most recent inbound message
#   - CapturingTenantEmailSender.vendor is always 'memory'
#   - External IDs generated during simulation follow pattern 'sim-{stepIndex}-{random}' or 'sim-email-{N}'
#   - All database operations are tenant-scoped via world.tenantId

class CapturingTenantEmailSender:
    """In-process TenantEmailSender used during scenarios. Captures email-shaped action payloads so assertions and transcript can inspect what would have hit the wire."""
    vendor: string                           # required, Always 'memory'
    sends: Array<{tenantId: string, message: TenantOutboundEmail}> # required, Captured outbound email sends during simulation

class RunScenarioArgs:
    """Arguments for runScenario function"""
    scenario: SimulationScenario             # required, The scenario to execute
    receptionistTransport: AgentTransport    # required, Transport layer for receptionist agent

class DispatchArgs:
    """Arguments for dispatchStep function"""
    step: SimulationStep                     # required, The current step to dispatch
    stepIndex: number                        # required, Zero-based index of the step
    world: SimulationWorld                   # required, The simulation world state
    receptionistTransport: AgentTransport    # required, Transport for receptionist agent
    telephony: MemoryTelephony               # required, In-memory telephony adapter
    emailSender: TenantEmailSender           # required, Email sender adapter
    lastInboundByPersona: Map<string, Message> # required, Tracks most-recent inbound message per persona

async def runScenario(
    args: RunScenarioArgs,
) -> Promise<SimulationReport>:
    """
    Runs a simulation scenario end-to-end. Executes each step sequentially, builds a transcript, runs all assertions, and returns a report. Does NOT throw on assertion failure; the caller decides how to handle failed assertions.

    Preconditions:
      - args.scenario must have a valid setUp function
      - args.scenario.steps must be an array
      - args.scenario.assertions must be an array
      - args.receptionistTransport must be a valid AgentTransport

    Postconditions:
      - Returns a SimulationReport with transcript entries for each step
      - report.passed is true only if all assertions passed
      - report.assertions contains one result per scenario assertion
      - report.transcript.length equals scenario.steps.length (including error entries)

    Errors:
      - step_execution_error (Error): dispatchStep throws an exception
          handled: true
          logged: true
          transcript_entry: error
      - assertion_check_error (Error): assertion.check() throws an exception
          handled: true
          result: passed=false

    Side effects: Creates MemoryTelephony and CapturingTenantEmailSender instances, Calls scenario.setUp() which may create database records, Executes each step via dispatchStep, which may call ingestInboundSms, runReceptionist, decideAction, shipOutboundActions, readProjection, Logs warnings for step failures via logger.warn, Executes scenario assertions which may read database state
    Idempotent: no
    """
    ...

async def dispatchStep(
    args: DispatchArgs,
) -> Promise<TranscriptEntry>:
    """
    Dispatches a single simulation step by switching on step.kind and calling the appropriate production function (ingestInboundSms, runReceptionist, decideAction, shipOutboundActions, readProjection). Returns a TranscriptEntry describing the outcome.

    Preconditions:
      - args.step.kind must be one of: inbound_sms, inbound_email, run_receptionist, review_queue_decide, worker_review_next_pending, ship_outbound, regulator_read
      - For inbound_sms: persona must have phoneE164 in config
      - For inbound_email: persona must have email in config
      - For run_receptionist: persona must have a prior inbound message in lastInboundByPersona
      - For review_queue_decide: persona must have a customerId in world.customerIds
      - For regulator_read: persona must have pluginId in config

    Postconditions:
      - Returns TranscriptEntry with stepIndex, label, personaId, kind, outcome, observations
      - For inbound_sms with valid persona: calls ingestInboundSms and updates lastInboundByPersona if inserted
      - For inbound_email with valid persona: creates/finds customer and conversation, inserts email, updates lastInboundByPersona if inserted
      - For run_receptionist: calls runReceptionist with inbound message context
      - For review_queue_decide: finds oldest pending action for customer and calls decideAction
      - For worker_review_next_pending: finds oldest pending action, calls step.decide(), then decideAction
      - For ship_outbound: calls shipOutboundActions with emailSender and telephony
      - For regulator_read: calls readProjection with pluginId, projection name, and args

    Errors:
      - missing_persona_phone (TranscriptEntry with outcome='error'): inbound_sms step and persona has no phoneE164
          observations: error message
      - missing_persona_email (TranscriptEntry with outcome='error'): inbound_email step and persona has no email
          observations: error message
      - missing_inbound_message (TranscriptEntry with outcome='error'): run_receptionist step and no inbound message recorded for persona
          observations: error message
      - missing_customer_id (TranscriptEntry with outcome='error'): review_queue_decide step and no customerId for persona
          observations: error message
      - missing_plugin_id (TranscriptEntry with outcome='error'): regulator_read step and persona has no pluginId
          observations: error message
      - projection_read_denied (TranscriptEntry with outcome='denied'): readProjection throws an exception
          observations: error message

    Side effects: inbound_sms: creates messages, customers, conversations via ingestInboundSms, inbound_email: creates customers, conversations, messages via findOrCreateCustomerByEmail, createConversation, insertInboundEmail, run_receptionist: creates actions via runReceptionist, review_queue_decide: updates action disposition via decideAction, worker_review_next_pending: updates action disposition via decideAction, ship_outbound: sends outbound messages via emailSender and telephony adapters, regulator_read: reads projection data via readProjection, Mutates args.lastInboundByPersona map for inbound_sms and inbound_email steps
    Idempotent: no
    """
    ...

async def actionsForPersona(
    world: SimulationWorld,
    personaId: string,
) -> Promise<readonly Action[]>:
    """
    Convenience function for assertions. Retrieves all actions (including completed ones) attributed to a persona's customer. Allows tests to introspect disposition, rationale, etc.

    Preconditions:
      - world.customerIds must be a Map

    Postconditions:
      - Returns empty array if personaId has no customerId in world
      - Returns all actions for the persona's customer ordered by created_at ASC

    Side effects: none
    Idempotent: no
    """
    ...

async def listAllActionsForCustomer(
    tenantId: TenantId,
    customerId: CustomerId,
) -> Promise<readonly Action[]>:
    """
    Internal helper that queries all actions for a given customer from the database, ordered by created_at ASC.

    Preconditions:
      - tenantId and customerId must be valid identifiers

    Postconditions:
      - Returns all actions for the customer ordered by created_at ASC
      - Each action contains id, actionType, reviewClass, disposition, payload, payloadFinal, rationale, shippedAt, externalSendId

    Errors:
      - database_query_error (Error): Database query fails

    Side effects: none
    Idempotent: no
    """
    ...

async def CapturingTenantEmailSender.send(
    args: {tenantId: string, message: TenantOutboundEmail},
) -> Promise<TenantOutboundResult>:
    """
    Captures outbound email sends during simulation. Pushes the email to the sends array and returns a synthetic result with generated externalId and externalThreadId.

    Postconditions:
      - Pushes {tenantId, message} to this.sends array
      - Returns TenantOutboundResult with externalId='sim-email-{N}' where N is sends.length
      - Returns externalThreadId from message if present, else 'sim-thr-{N}'

    Side effects: Mutates this.sends array by appending the email
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['CapturingTenantEmailSender', 'RunScenarioArgs', 'DispatchArgs', 'runScenario', 'Error', 'dispatchStep', "TranscriptEntry with outcome='error'", "TranscriptEntry with outcome='denied'", 'actionsForPersona', 'listAllActionsForCustomer']
