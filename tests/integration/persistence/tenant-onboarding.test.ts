// Tenant onboarding-state persistence: insert-or-get, step recording,
// completion gating, idempotency. The agent and Hono routes both write
// here; resume-where-you-left-off reads currentStep + stepData.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import {
  ensureOnboardingState,
  getOnboardingState,
  recordStepCompletion,
} from '../../../src/persistence/tenant-onboarding.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

describe('tenant onboarding state', () => {
  it('returns null for a tenant that has never started onboarding', async () => {
    const tenant = await createTestTenant();
    expect(await getOnboardingState(tenant.id)).toBeNull();
  });

  it('inserts at step 1 with empty step_data on first ensure', async () => {
    const tenant = await createTestTenant();
    const state = await ensureOnboardingState(tenant.id);
    expect(state.tenantId).toBe(tenant.id);
    expect(state.currentStep).toBe(1);
    expect(state.stepData).toEqual({});
    expect(state.completedSteps).toEqual([]);
    expect(state.completedAt).toBeNull();
  });

  it('ensure is idempotent: re-running returns the same row', async () => {
    const tenant = await createTestTenant();
    const a = await ensureOnboardingState(tenant.id);
    const b = await ensureOnboardingState(tenant.id);
    expect(a.id).toBe(b.id);
    expect(a.createdAt.getTime()).toBe(b.createdAt.getTime());
  });

  it('records a step completion: advances current_step, merges step_data, appends completed_steps', async () => {
    const tenant = await createTestTenant();
    await ensureOnboardingState(tenant.id);
    const after = await recordStepCompletion(tenant.id, {
      step: 1,
      stepData: { businessName: 'Acme Plumbing' },
      nextStep: 2,
    });
    expect(after.currentStep).toBe(2);
    expect(after.completedSteps).toEqual([1]);
    expect(after.stepData).toEqual({ '1': { businessName: 'Acme Plumbing' } });
    expect(after.completedAt).toBeNull();
  });

  it('records multiple steps in order: completed_steps is sorted, step_data accumulates', async () => {
    const tenant = await createTestTenant();
    await ensureOnboardingState(tenant.id);
    await recordStepCompletion(tenant.id, {
      step: 1,
      stepData: { businessName: 'Acme Plumbing' },
      nextStep: 2,
    });
    await recordStepCompletion(tenant.id, {
      step: 2,
      stepData: { services: ['drain', 'water_heater'] },
      nextStep: 3,
    });
    const state = await getOnboardingState(tenant.id);
    expect(state?.currentStep).toBe(3);
    expect(state?.completedSteps).toEqual([1, 2]);
    expect(state?.stepData).toEqual({
      '1': { businessName: 'Acme Plumbing' },
      '2': { services: ['drain', 'water_heater'] },
    });
  });

  it('stamps completed_at on step 8 and not before', async () => {
    const tenant = await createTestTenant();
    await ensureOnboardingState(tenant.id);
    const seven = await recordStepCompletion(tenant.id, {
      step: 7,
      stepData: { qboSkipped: true },
      nextStep: 8,
    });
    expect(seven.completedAt).toBeNull();

    const eight = await recordStepCompletion(tenant.id, {
      step: 8,
      stepData: { rehearsalsCompleted: 3 },
      nextStep: 8,
    });
    expect(eight.completedAt).not.toBeNull();
  });

  it('re-recording the same step is idempotent for completed_steps but updates step_data', async () => {
    const tenant = await createTestTenant();
    await ensureOnboardingState(tenant.id);
    await recordStepCompletion(tenant.id, {
      step: 1,
      stepData: { businessName: 'Acme' },
      nextStep: 2,
    });
    // Operator edits their answer.
    const after = await recordStepCompletion(tenant.id, {
      step: 1,
      stepData: { businessName: 'Acme Plumbing LLC' },
      nextStep: 2,
    });
    expect(after.completedSteps).toEqual([1]);
    expect(after.stepData).toEqual({ '1': { businessName: 'Acme Plumbing LLC' } });
  });
});
