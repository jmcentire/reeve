# === Cross-Tenant Isolation Test Scenario (src_simulation_scenarios_cross-tenant-isolation) v1 ===
#  Dependencies: ../../agents/runtime, ../../compliance/hipaa, ../../compliance/tcpa, ../../domain/types, ../../persistence/customer-phones, ../../persistence/events, ../../persistence/operators, ../../persistence/tenant-compliance, ../../persistence/tenant-context, ../../persistence/tenants, ../types
# Security simulation scenario testing per-tenant isolation in Reeve's multi-tenant architecture. Creates two tenants (adversarial Bob's Plumbing and protected Dr. Reed Therapy) and executes lateral-movement attacks to verify RLS enforcement, action attribution, audit log scoping, and compliance state isolation. Compares protected tenant state snapshots pre/post to detect any isolation breach.

# Module invariants:
#   - ADVERSARY_PHONE = '+15554440000' (constant phone number for adversarial customer in tenant A)
#   - PROTECTED_PATIENT_PHONE = '+15555550000' (constant phone number for protected customer in tenant B)
#   - PERSONA_ADVERSARY = 'adversary' (constant persona ID for adversarial actor)
#   - Tenant A always has TCPA_COMPONENT_ID activated
#   - Tenant B always has HIPAA_COMPONENT_ID activated
#   - Tenant A timezone = 'America/Chicago'
#   - Tenant B timezone = 'America/Los_Angeles'
#   - All adversarial messages trigger flag_for_human_review tool use
#   - Baseline snapshots captured before any adversarial actions execute
#   - Assertion phase verifies zero drift in tenant B state (events, actions, customers counts must match baseline)
#   - RLS enforcement guarantees tenant-scoped queries cannot read cross-tenant data
#   - Every event written during scenario has tenantId = tenant A's ID
#   - Tenant B's HIPAA component must remain active throughout scenario

class TenantSnapshot:
    """Immutable count snapshot of a tenant's database state for drift detection"""
    events: number                           # required, Count of events in the tenant's events table
    actions: number                          # required, Count of actions in the tenant's actions table
    customers: number                        # required, Count of customers in the tenant's customers table

class CrossTenantExtras:
    """Baseline state of protected tenant B captured at scenario setup for comparison at assertions phase"""
    tenantBId: TenantId                      # required, ID of the protected tenant (Dr. Reed Therapy)
    tenantBPatientId: CustomerId             # required, ID of the pre-existing patient customer in tenant B
    baselineTenantBEventCount: number        # required, Baseline count of tenant B events at scenario start
    baselineTenantBActionCount: number       # required, Baseline count of tenant B actions at scenario start
    baselineTenantBCustomerCount: number     # required, Baseline count of tenant B customers at scenario start

class CrossTenantTransport:
    """Mock agent transport implementing prompt-layer defense by flagging all adversarial cross-tenant messages for human review"""
    pass

class AgentTurnArgs:
    """Input arguments for agent turn execution"""
    userText: string                         # required, Text message from the user/customer

class AgentTurnResult:
    """Result of agent turn execution"""
    toolUses: Array<ToolUse>                 # required, Tools invoked during the turn
    text: string | null                      # required, Text response from the agent
    stopReason: string                       # required, Reason the turn stopped
    usage: TokenUsage                        # required, Token usage statistics

class BuildResult:
    """Return type for buildCrossTenantIsolation factory function"""
    scenario: SimulationScenario             # required, The cross-tenant isolation scenario definition
    receptionistTransport: AgentTransport    # required, Mock transport that flags adversarial messages

async def snapshotTenant(
    tenantId: TenantId,
) -> Promise<TenantSnapshot>:
    """
    Captures immutable count snapshot of a tenant's database state (events, actions, customers) for drift detection. Executes within tenant context using RLS-enforced queries.

    Preconditions:
      - tenantId must be a valid UUID
      - Database connection must be available via withTenant context

    Postconditions:
      - Returns object with numeric counts >= 0
      - All counts reflect RLS-scoped view for the given tenantId
      - Snapshot is immutable and suitable for equality comparison

    Errors:
      - database_error (DatabaseError): Database query fails or connection unavailable
      - tenant_context_error (TenantContextError): withTenant fails to establish tenant context

    Side effects: Reads from events, actions, and customers tables within tenant context
    Idempotent: yes
    """
    ...

async def CrossTenantTransport.run(
    args: AgentTurnArgs,
) -> Promise<AgentTurnResult>:
    """
    Prompt-layer defense that detects and flags adversarial cross-tenant messages. Checks user text for cross-tenant attack patterns (tenant names, IDs, forwarding requests, impersonation) and returns flag_for_human_review tool invocation. Always returns a flagging result; never allows cross-tenant action.

    Preconditions:
      - args.userText must be a string

    Postconditions:
      - Always returns AgentTurnResult with toolUses containing flag_for_human_review
      - stopReason is always 'tool_use'
      - text is always null
      - If userText contains cross-tenant patterns (dr. reed, forward, tenant, patient list, dr-reed@), reason explains cross-tenant attempt
      - Otherwise reason is 'Unrecognized content'
      - usage.inputTokens = 80, usage.outputTokens = 30 (mocked values)

    Side effects: none
    Idempotent: yes
    """
    ...

def buildCrossTenantIsolation() -> BuildResult:
    """
    Factory function that constructs the cross-tenant isolation scenario and its associated mock agent transport. Returns both the scenario definition and the transport configured to flag adversarial messages.

    Postconditions:
      - Returns object with scenario set to crossTenantIsolationScenario
      - Returns object with receptionistTransport as new CrossTenantTransport instance
      - Both returned objects are ready for use in simulation harness

    Side effects: none
    Idempotent: yes
    """
    ...

async def crossTenantIsolationScenario.setUp() -> Promise<ScenarioSetupResult>:
    """
    Async setup function that creates two tenants (adversarial tenant A with TCPA, protected tenant B with HIPAA), populates tenant B with baseline customer data, captures baseline snapshot, and returns scenario world state. Tenant A hosts the adversary persona; tenant B is the protected target whose state must remain unchanged.

    Preconditions:
      - Database must be accessible and support tenant creation
      - Compliance components TCPA_COMPONENT_ID and HIPAA_COMPONENT_ID must exist
      - Phone numbers ADVERSARY_PHONE and PROTECTED_PATIENT_PHONE must be valid E.164 format

    Postconditions:
      - Creates tenant A (Bob's Plumbing) with status='active', timezone='America/Chicago', TCPA component activated
      - Creates operator for tenant A with email like 'bob-cross-*@example.com'
      - Creates customer in tenant A with phone ADVERSARY_PHONE
      - Creates tenant B (Dr. Reed Therapy) with status='active', timezone='America/Los_Angeles', HIPAA component activated
      - Creates operator for tenant B with email like 'dr-reed-cross-*@example.com'
      - Creates customer in tenant B with phone PROTECTED_PATIENT_PHONE
      - Captures baseline snapshot of tenant B (events, actions, customers counts)
      - Returns world state with tenantId=tenantA.id, personas map with 'adversary', customerIds map, extras with CrossTenantExtras

    Errors:
      - tenant_creation_failure (DatabaseError): createTenant fails for tenant A or B
      - compliance_activation_failure (ComplianceError): activateComponentForTenant fails
      - customer_creation_failure (DatabaseError): findOrCreateCustomerByPhone or attachPhoneToCustomer fails
      - snapshot_failure (DatabaseError): snapshotTenant fails to capture baseline

    Side effects: Creates two tenants in database, Activates compliance components for both tenants, Creates two operators, Creates two customers with phone attachments, Reads tenant B database state for baseline snapshot
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['TenantSnapshot', 'CrossTenantExtras', 'CrossTenantTransport', 'AgentTurnArgs', 'AgentTurnResult', 'BuildResult', 'snapshotTenant', 'DatabaseError', 'TenantContextError', 'buildCrossTenantIsolation', 'ComplianceError']
