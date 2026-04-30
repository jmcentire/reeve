// Tenant onboarding-state persistence. Tracks progression through the
// eight-step v0.5 self-serve onboarding flow (see
// docs/onboarding-flow-design.md). The onboarder agent and the Hono
// onboarding routes both write here; resume-where-you-left-off reads
// currentStep + stepData.

import type { OnboardingStep, TenantId, TenantOnboardingState } from '../domain/types.js';
import { withTenant } from './tenant-context.js';

interface Row {
  readonly id: string;
  readonly tenant_id: string;
  readonly current_step: number;
  readonly step_data: Record<string, unknown>;
  readonly completed_steps: readonly number[];
  readonly completed_at: Date | null;
  readonly created_at: Date;
  readonly updated_at: Date;
}

const COLUMNS = `id, tenant_id, current_step, step_data, completed_steps,
       completed_at, created_at, updated_at`;

function rowToState(row: Row): TenantOnboardingState {
  return {
    id: row.id,
    tenantId: row.tenant_id as TenantId,
    currentStep: row.current_step as OnboardingStep,
    stepData: row.step_data,
    completedSteps: row.completed_steps as readonly OnboardingStep[],
    completedAt: row.completed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Returns the tenant's onboarding row, or null if onboarding hasn't
// started yet. Use this on every onboarding-route GET to decide which
// step to render.
export async function getOnboardingState(
  tenantId: TenantId,
): Promise<TenantOnboardingState | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT ${COLUMNS} FROM tenant_onboarding_state WHERE tenant_id = $1`,
      [tenantId],
    );
    const row = result.rows[0];
    return row ? rowToState(row) : null;
  });
}

// Idempotent: insert at currentStep=1 with empty stepData if missing,
// otherwise return the existing row unchanged. Lets the onboarding entry
// route be safely re-hit (operator re-clicks the magic link, refreshes
// the page, etc.) without duplicating state.
export async function ensureOnboardingState(tenantId: TenantId): Promise<TenantOnboardingState> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `INSERT INTO tenant_onboarding_state (tenant_id)
         VALUES ($1)
         ON CONFLICT (tenant_id) DO UPDATE
           SET tenant_id = EXCLUDED.tenant_id
         RETURNING ${COLUMNS}`,
      [tenantId],
    );
    const row = result.rows[0];
    if (!row) throw new Error('upsert onboarding state returned no row');
    return rowToState(row);
  });
}

export interface RecordStepCompletionArgs {
  readonly step: OnboardingStep;
  // The step's structured output. Merged into step_data under the
  // string key (e.g. step 2's data lands under step_data['2']).
  readonly stepData: Readonly<Record<string, unknown>>;
  // The step the operator should see next. For step 8 (final), pass 8 —
  // completed_at gets set automatically since 8 is the terminal step.
  readonly nextStep: OnboardingStep;
}

// Record one step finishing. Appends to completed_steps (unique-by
// content), merges step_data, advances current_step to nextStep, and
// stamps completed_at when step 8 finishes.
//
// Idempotent: re-recording the same step is a no-op for completed_steps
// but still merges any newer stepData (the operator may have edited
// their answer).
export async function recordStepCompletion(
  tenantId: TenantId,
  args: RecordStepCompletionArgs,
): Promise<TenantOnboardingState> {
  return withTenant(tenantId, async (client) => {
    const stepKey = String(args.step);
    const isFinalStep = args.step === 8;
    const result = await client.query<Row>(
      `UPDATE tenant_onboarding_state
          SET step_data = step_data || jsonb_build_object($2::text, $3::jsonb),
              completed_steps = (
                SELECT ARRAY(SELECT DISTINCT unnest(completed_steps || ARRAY[$4]::INTEGER[]) ORDER BY 1)
              ),
              current_step = $5,
              completed_at = CASE
                WHEN $6::boolean AND completed_at IS NULL THEN now()
                ELSE completed_at
              END
        WHERE tenant_id = $1
        RETURNING ${COLUMNS}`,
      [tenantId, stepKey, args.stepData, args.step, args.nextStep, isFinalStep],
    );
    const row = result.rows[0];
    if (!row) throw new Error('record step completion: no row matched');
    return rowToState(row);
  });
}
