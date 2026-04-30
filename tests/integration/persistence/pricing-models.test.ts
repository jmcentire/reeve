// Pricing models persistence: versioned active model per tenant per
// currency. Activation is driven by the action lifecycle — the only
// supported entry point is activatePricingModelFromAction with an
// approved/edited propose_pricing_model action. This test exercises:
//   - the simple activate path,
//   - the close-old-then-insert-new transition,
//   - idempotency under repeat calls,
//   - the no-op branches (wrong action type, wrong disposition,
//     unrecognized payload),
//   - tenant isolation (RLS),
//   - the audit history listing.

import { afterAll, describe, expect, it } from 'vitest';
import {
  type ActionId,
  createAction,
  decideAction,
  markActionFailed,
} from '../../../src/persistence/actions.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { createOperator } from '../../../src/persistence/operators.js';
import {
  activatePricingModelFromAction,
  getCurrentPricingModel,
  listPricingModelVersions,
} from '../../../src/persistence/pricing-models.js';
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

const proposalPayload = (overrides: Partial<Record<string, unknown>> = {}) => ({
  currency: 'USD',
  entries: [
    {
      serviceName: 'Drain unclog',
      category: null,
      unit: 'flat',
      amountCents: 15_000,
      amountMinCents: null,
      amountMaxCents: null,
      notes: null,
      source: 'website',
    },
  ],
  notes: 'first version',
  scrapeUrls: ['https://x.example.com/'],
  invoiceSampleSize: 0,
  modelConfidence: 0.7,
  reasoning: 'simple test',
  ...overrides,
});

async function createApprovedProposal(
  tenantId: ReturnType<typeof createTestTenant> extends Promise<{ id: infer I }> ? I : never,
  payload: ReturnType<typeof proposalPayload>,
): Promise<{ actionId: ActionId; operatorId: string }> {
  // Helper creates journeyman operators so a single tenant can have
  // multiple approved proposals without violating
  // operators_one_owner_per_tenant.
  const operator = await createOperator(tenantId, {
    email: `op-${Math.random()}@example.com`,
    displayName: 'Op',
    role: 'journeyman',
  });
  const action = await createAction(tenantId, {
    proposedBy: 'pricing',
    actionType: 'propose_pricing_model',
    reviewClass: 'sensitive',
    confidence: 0.7,
    payload,
  });
  await decideAction(tenantId, action.id, {
    disposition: 'approved',
    operatorId: operator.id,
  });
  return { actionId: action.id, operatorId: operator.id };
}

describe('pricing-models persistence', () => {
  it('activates a fresh model when none is active and getCurrentPricingModel returns it', async () => {
    const tenant = await createTestTenant();
    const { actionId } = await createApprovedProposal(tenant.id, proposalPayload());

    const result = await activatePricingModelFromAction(tenant.id, actionId);
    expect(result.kind).toBe('activated');

    const current = await getCurrentPricingModel(tenant.id);
    expect(current).not.toBeNull();
    expect(current?.currency).toBe('USD');
    expect(current?.entries).toHaveLength(1);
    expect(current?.entries[0]?.serviceName).toBe('Drain unclog');
    expect(current?.notes).toBe('first version');
    expect(current?.sourceActionId).toBe(actionId);
    expect(current?.validUntil).toBeNull();
  });

  it('closes the prior version and activates a new one on a second approval', async () => {
    const tenant = await createTestTenant();
    const first = await createApprovedProposal(tenant.id, proposalPayload({ notes: 'v1' }));
    await activatePricingModelFromAction(tenant.id, first.actionId);

    const second = await createApprovedProposal(
      tenant.id,
      proposalPayload({
        notes: 'v2',
        entries: [
          {
            serviceName: 'Drain unclog',
            category: null,
            unit: 'flat',
            amountCents: 17_500,
            amountMinCents: null,
            amountMaxCents: null,
            notes: null,
            source: 'website',
          },
        ],
      }),
    );
    const result = await activatePricingModelFromAction(tenant.id, second.actionId);
    expect(result.kind).toBe('activated');

    const current = await getCurrentPricingModel(tenant.id);
    expect(current?.notes).toBe('v2');
    expect(current?.entries[0]?.amountCents).toBe(17_500);

    const versions = await listPricingModelVersions(tenant.id);
    expect(versions).toHaveLength(2);
    // newest first
    expect(versions[0]?.notes).toBe('v2');
    expect(versions[0]?.validUntil).toBeNull();
    expect(versions[1]?.notes).toBe('v1');
    expect(versions[1]?.validUntil).not.toBeNull();
  });

  it('uses payload_final when the operator edited the proposal', async () => {
    const tenant = await createTestTenant();
    const operator = await createOperator(tenant.id, {
      email: 'op-edit@example.com',
      displayName: 'OpEdit',
    });
    const action = await createAction(tenant.id, {
      proposedBy: 'pricing',
      actionType: 'propose_pricing_model',
      reviewClass: 'sensitive',
      confidence: 0.7,
      payload: proposalPayload({ notes: 'agent-original' }),
    });
    await decideAction(tenant.id, action.id, {
      disposition: 'edited',
      operatorId: operator.id,
      payloadFinal: proposalPayload({ notes: 'operator-corrected' }),
    });

    await activatePricingModelFromAction(tenant.id, action.id);
    const current = await getCurrentPricingModel(tenant.id);
    expect(current?.notes).toBe('operator-corrected');
  });

  it('is idempotent when called twice on the same action', async () => {
    const tenant = await createTestTenant();
    const { actionId } = await createApprovedProposal(tenant.id, proposalPayload());

    const first = await activatePricingModelFromAction(tenant.id, actionId);
    expect(first.kind).toBe('activated');

    const second = await activatePricingModelFromAction(tenant.id, actionId);
    expect(second.kind).toBe('noop');
    if (second.kind === 'noop') {
      expect(second.reason).toMatch(/already active/);
    }

    const versions = await listPricingModelVersions(tenant.id);
    expect(versions).toHaveLength(1);
  });

  it('no-ops when the action is rejected, not yet decided, or not a pricing proposal', async () => {
    const tenant = await createTestTenant();
    const operator = await createOperator(tenant.id, {
      email: 'op-no@example.com',
      displayName: 'OpNo',
    });

    // 1) Pending action — not yet decided.
    const pendingAction = await createAction(tenant.id, {
      proposedBy: 'pricing',
      actionType: 'propose_pricing_model',
      reviewClass: 'sensitive',
      confidence: 0.7,
      payload: proposalPayload(),
    });
    const pendingResult = await activatePricingModelFromAction(tenant.id, pendingAction.id);
    expect(pendingResult.kind).toBe('noop');

    // 2) Rejected action.
    const rejectedAction = await createAction(tenant.id, {
      proposedBy: 'pricing',
      actionType: 'propose_pricing_model',
      reviewClass: 'sensitive',
      confidence: 0.7,
      payload: proposalPayload(),
    });
    await decideAction(tenant.id, rejectedAction.id, {
      disposition: 'rejected',
      operatorId: operator.id,
    });
    const rejectedResult = await activatePricingModelFromAction(tenant.id, rejectedAction.id);
    expect(rejectedResult.kind).toBe('noop');

    // 3) Wrong action type.
    const otherAction = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.5,
      payload: { to: 'a@b', subject: 's', body: 'b' },
    });
    await decideAction(tenant.id, otherAction.id, {
      disposition: 'approved',
      operatorId: operator.id,
    });
    const otherResult = await activatePricingModelFromAction(tenant.id, otherAction.id);
    expect(otherResult.kind).toBe('noop');

    // No version should have been created across any of these.
    expect(await listPricingModelVersions(tenant.id)).toHaveLength(0);
  });

  it('no-ops when the payload does not look like a proposal (currency missing or wrong shape)', async () => {
    const tenant = await createTestTenant();
    const operator = await createOperator(tenant.id, {
      email: 'op-mal@example.com',
      displayName: 'OpMal',
    });
    const malformed = await createAction(tenant.id, {
      proposedBy: 'pricing',
      actionType: 'propose_pricing_model',
      reviewClass: 'sensitive',
      confidence: 0.5,
      payload: { entries: [], reasoning: 'malformed: no currency' },
    });
    await decideAction(tenant.id, malformed.id, {
      disposition: 'approved',
      operatorId: operator.id,
    });

    const result = await activatePricingModelFromAction(tenant.id, malformed.id);
    expect(result.kind).toBe('noop');
    expect(await listPricingModelVersions(tenant.id)).toHaveLength(0);
  });

  it('isolates pricing models across tenants (RLS)', async () => {
    const a = await createTestTenant('A');
    const b = await createTestTenant('B');
    const aProp = await createApprovedProposal(a.id, proposalPayload({ notes: 'A model' }));
    await activatePricingModelFromAction(a.id, aProp.actionId);

    const seenFromB = await getCurrentPricingModel(b.id);
    expect(seenFromB).toBeNull();

    const seenFromA = await getCurrentPricingModel(a.id);
    expect(seenFromA?.notes).toBe('A model');
  });

  it('a downstream markActionFailed does not impact an already-activated model', async () => {
    // The action lifecycle allows markActionFailed on approved/edited
    // actions (e.g., a send failed). For pricing this should be rare —
    // there is no downstream "send" — but this guard documents the
    // expectation: closing an active version requires a NEW proposal,
    // not a failure on the prior one.
    const tenant = await createTestTenant();
    const { actionId } = await createApprovedProposal(tenant.id, proposalPayload());
    await activatePricingModelFromAction(tenant.id, actionId);

    await markActionFailed(tenant.id, actionId, 'simulated downstream failure');

    const current = await getCurrentPricingModel(tenant.id);
    expect(current).not.toBeNull();
    expect(current?.validUntil).toBeNull();
  });
});
