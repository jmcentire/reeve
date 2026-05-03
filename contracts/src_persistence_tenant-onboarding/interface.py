# === Tenant Onboarding State Persistence (src_persistence_tenant-onboarding) v1 ===
#  Dependencies: ../domain/types, ./tenant-context
# Tracks progression through the eight-step v0.5 self-serve onboarding flow. Manages tenant onboarding state including current step, completed steps, step data, and completion timestamps. Written by the onboarder agent and Hono onboarding routes; read by resume-where-you-left-off functionality.

# Module invariants:
#   - COLUMNS constant defines the exact column list for all SELECT and RETURNING clauses
#   - OnboardingStep range is 1-8 (eight-step flow)
#   - Step 8 is the terminal/final step that triggers completed_at timestamp
#   - completed_steps array is always sorted and deduplicated
#   - step_data keys are string representations of step numbers
#   - completed_at can only transition from null to a timestamp, never back to null

class Row:
    """Internal database row representation of tenant onboarding state"""
    id: string                               # required, Unique identifier for the onboarding state record
    tenant_id: string                        # required, Foreign key to tenant
    current_step: number                     # required, The current step number (1-8) in the onboarding flow
    step_data: Record<string, unknown>       # required, Structured data collected from completed steps, keyed by step number
    completed_steps: readonly number[]       # required, Array of step numbers that have been completed
    completed_at: Date | null                # required, Timestamp when step 8 (final step) was completed, null if not yet complete
    created_at: Date                         # required, Timestamp of record creation
    updated_at: Date                         # required, Timestamp of last update

class RecordStepCompletionArgs:
    """Arguments for recording completion of an onboarding step"""
    step: OnboardingStep                     # required, The step number (1-8) that was just completed
    stepData: Readonly<Record<string, unknown>> # required, The step's structured output data, merged into step_data under the string key matching the step number
    nextStep: OnboardingStep                 # required, The step the operator should see next; for step 8 (final), pass 8 which triggers completed_at timestamp

def rowToState(
    row: Row,
) -> TenantOnboardingState:
    """
    Transforms a database Row into a TenantOnboardingState domain object by mapping snake_case fields to camelCase and casting types

    Postconditions:
      - Returns a TenantOnboardingState with all fields mapped from the input row
      - tenant_id is cast to TenantId type
      - current_step is cast to OnboardingStep type
      - completed_steps array elements are cast to OnboardingStep type

    Side effects: none
    Idempotent: no
    """
    ...

async def getOnboardingState(
    tenantId: TenantId,
) -> Promise<TenantOnboardingState | null>:
    """
    Returns the tenant's onboarding state row, or null if onboarding hasn't started yet. Used on every onboarding-route GET to decide which step to render.

    Postconditions:
      - Returns TenantOnboardingState if a row exists for the tenant
      - Returns null if no onboarding state exists for the tenant

    Errors:
      - database_error (DatabaseError): Database query fails or connection error occurs

    Side effects: Queries tenant_onboarding_state table via database client
    Idempotent: no
    """
    ...

async def ensureOnboardingState(
    tenantId: TenantId,
) -> Promise<TenantOnboardingState>:
    """
    Idempotent operation: inserts a new onboarding state at currentStep=1 with empty stepData if missing, otherwise returns the existing row unchanged. Allows onboarding entry route to be safely re-hit without duplicating state.

    Postconditions:
      - A tenant_onboarding_state row exists for the given tenantId
      - If row was newly created, currentStep is initialized to 1 and stepData is empty
      - If row already existed, it is returned unchanged
      - Returns a valid TenantOnboardingState object

    Errors:
      - no_row_returned (Error): Upsert query returns no row (should never happen)
          message: upsert onboarding state returned no row
      - database_error (DatabaseError): Database query fails or connection error occurs

    Side effects: Inserts row into tenant_onboarding_state table if not exists, Uses ON CONFLICT to make operation idempotent
    Idempotent: yes
    """
    ...

async def recordStepCompletion(
    tenantId: TenantId,
    args: RecordStepCompletionArgs,
) -> Promise<TenantOnboardingState>:
    """
    Records one step finishing. Appends to completed_steps (unique-by-content), merges step_data, advances current_step to nextStep, and stamps completed_at when step 8 finishes. Idempotent: re-recording the same step is a no-op for completed_steps but still merges any newer stepData.

    Preconditions:
      - A tenant_onboarding_state row must exist for the given tenantId

    Postconditions:
      - The completed step is added to completed_steps array (deduplicated)
      - stepData for the completed step is merged into step_data under the step number key
      - current_step is updated to args.nextStep
      - If args.step === 8 and completed_at is null, completed_at is set to current timestamp
      - If args.step === 8 and completed_at is already set, it remains unchanged
      - Returns updated TenantOnboardingState

    Errors:
      - no_row_matched (Error): UPDATE query returns no rows (tenant_id not found)
          message: record step completion: no row matched
      - database_error (DatabaseError): Database query fails or connection error occurs

    Side effects: Updates tenant_onboarding_state row: step_data, completed_steps, current_step, and potentially completed_at
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['Row', 'RecordStepCompletionArgs', 'rowToState', 'getOnboardingState', 'DatabaseError', 'ensureOnboardingState', 'Error', 'recordStepCompletion']
