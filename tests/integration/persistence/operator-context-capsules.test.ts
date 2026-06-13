import { afterAll, describe, expect, it } from 'vitest';
import type { TenantEmailSender } from '../../../src/adapters/email/tenant-sender-interface.js';
import { buildAccessRequestPayload } from '../../../src/domain/privilege-context.js';
import { shipOutboundActions } from '../../../src/jobs/outbound-action.js';
import { createAction, decideAction } from '../../../src/persistence/actions.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { listActiveOperatorContextCapsules } from '../../../src/persistence/operator-context-capsules.js';
import { createOperator } from '../../../src/persistence/operators.js';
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

const unusedEmailSender: TenantEmailSender = {
  vendor: 'test',
  async send() {
    throw new Error('email sender should not be used for access_request');
  },
};

describe('operator_context_capsules persistence', () => {
  it('approval of an access_request creates a bounded context capsule', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-capsule@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const payload = buildAccessRequestPayload({
      requestedScope: 'financial_summary',
      requestedByHat: 'finance',
      requestedForHat: 'operations',
      reason: 'Use account status while drafting a booking reply.',
      intendedAction: 'draft booking reply',
      ttlMs: 60_000,
      reauthMs: 30_000,
      redactionPolicy: 'status_only',
      sourceRefs: [{ kind: 'invoice', id: 'inv_1', label: 'Invoice inv_1' }],
      content: { accountStatus: 'past_due' },
    });
    const action = await createAction(tenant.id, {
      proposedBy: 'operator-facing',
      actionType: 'access_request',
      reviewClass: 'sensitive',
      confidence: 1,
      payload: { ...payload },
    });

    await decideAction(tenant.id, action.id, {
      disposition: 'approved',
      operatorId: owner.id,
    });
    const shipped = await shipOutboundActions({ emailSender: unusedEmailSender, limit: 10 });
    expect(shipped.shipped).toBe(1);

    const capsules = await listActiveOperatorContextCapsules(tenant.id, owner.id, {
      recipientHat: 'operations',
    });
    expect(capsules).toHaveLength(1);
    expect(capsules[0]).toMatchObject({
      dataScope: 'financial_summary',
      originHat: 'finance',
      allowedRecipientHats: ['operations'],
      redactionPolicy: 'status_only',
      content: { accountStatus: 'past_due' },
    });
    expect(capsules[0]?.sourceRefs).toEqual([
      { kind: 'invoice', id: 'inv_1', label: 'Invoice inv_1' },
    ]);
  });
});
