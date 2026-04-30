// Role-scoped review-queue listing. Verifies that
// listPendingActionsForRole filters action_types into role-appropriate
// categories AND narrows by assignment for apprentice/journeyman.

import { afterAll, describe, expect, it } from 'vitest';
import { operatorId as toOperatorId } from '../../../src/domain/types.js';
import { createAction, listPendingActionsForRole } from '../../../src/persistence/actions.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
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

// A throwaway operator id used for owner/bookkeeper/read_only viewers
// where the function ignores the id (assignment isn't a filter for them).
const ANY_VIEWER = toOperatorId('00000000-0000-0000-0000-000000000abc');

async function seedAllCategories(tenantId: import('../../../src/domain/types.js').TenantId) {
  // One action of each category. Uses 'standard' review class throughout
  // — this test cares about category, not class.
  const work = await createAction(tenantId, {
    proposedBy: 'receptionist',
    actionType: 'send_email_reply',
    reviewClass: 'standard',
    confidence: 0.9,
    payload: { to: 'a@example.com', subject: 's', body: 'b' },
  });
  const financial = await createAction(tenantId, {
    proposedBy: 'collections',
    actionType: 'issue_refund',
    reviewClass: 'sensitive',
    confidence: 0.5,
    payload: { amountCents: 100 },
  });
  const policy = await createAction(tenantId, {
    proposedBy: 'operator-facing',
    actionType: 'set_tenant_policy',
    reviewClass: 'sensitive',
    confidence: 0.9,
    payload: { rule: 'pricing_floor', value: 50 },
  });
  const restricted = await createAction(tenantId, {
    proposedBy: 'operator-facing',
    actionType: 'close_account',
    reviewClass: 'restricted',
    confidence: 0.9,
    payload: { reason: 'requested by customer' },
  });
  return { work, financial, policy, restricted };
}

describe('listPendingActionsForRole', () => {
  it('owner sees all categories', async () => {
    const tenant = await createTestTenant();
    const seeded = await seedAllCategories(tenant.id);
    const list = await listPendingActionsForRole(tenant.id, 'owner', ANY_VIEWER);
    const ids = list.map((a) => a.id);
    expect(ids).toContain(seeded.work.id);
    expect(ids).toContain(seeded.financial.id);
    expect(ids).toContain(seeded.policy.id);
    expect(ids).toContain(seeded.restricted.id);
  });

  it('read_only sees all categories', async () => {
    const tenant = await createTestTenant();
    const seeded = await seedAllCategories(tenant.id);
    const list = await listPendingActionsForRole(tenant.id, 'read_only', ANY_VIEWER);
    expect(list.map((a) => a.id)).toHaveLength(4);
    void seeded;
  });

  it('journeyman sees unassigned + their own work-category actions', async () => {
    const tenant = await createTestTenant();
    const seeded = await seedAllCategories(tenant.id); // work is unassigned
    const list = await listPendingActionsForRole(tenant.id, 'journeyman', ANY_VIEWER);
    const ids = list.map((a) => a.id);
    expect(ids).toContain(seeded.work.id);
    expect(ids).not.toContain(seeded.financial.id);
    expect(ids).not.toContain(seeded.policy.id);
    expect(ids).not.toContain(seeded.restricted.id);
  });

  it('apprentice sees only work-category actions assigned to them', async () => {
    const tenant = await createTestTenant();
    const seeded = await seedAllCategories(tenant.id); // work is unassigned
    // Unassigned work is invisible to apprentice — they need their own
    // work-id to see anything.
    const list = await listPendingActionsForRole(tenant.id, 'apprentice', ANY_VIEWER);
    expect(list.map((a) => a.id)).toEqual([]);
    void seeded;
  });

  it('bookkeeper sees only financial-category actions', async () => {
    const tenant = await createTestTenant();
    const seeded = await seedAllCategories(tenant.id);
    const list = await listPendingActionsForRole(tenant.id, 'bookkeeper', ANY_VIEWER);
    const ids = list.map((a) => a.id);
    expect(ids).toEqual([seeded.financial.id]);
  });
});

describe('listPendingActionsForRole — assignment narrowing', () => {
  it('apprentice sees only work assigned to them', async () => {
    const tenant = await createTestTenant();
    await createOperator(tenant.id, {
      email: 'owner@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const me = await createOperator(tenant.id, {
      email: 'apprentice@example.com',
      displayName: 'Apprentice',
      status: 'active',
      role: 'apprentice',
    });
    const other = await createOperator(tenant.id, {
      email: 'other@example.com',
      displayName: 'Other',
      status: 'active',
      role: 'apprentice',
    });
    const mine = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.9,
      payload: { to: 'a@b.example' },
      assignedOperatorId: me.id,
    });
    const theirs = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.9,
      payload: { to: 'c@d.example' },
      assignedOperatorId: other.id,
    });
    const unassigned = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.9,
      payload: { to: 'e@f.example' },
    });
    const list = await listPendingActionsForRole(tenant.id, 'apprentice', me.id);
    const ids = list.map((a) => a.id);
    expect(ids).toContain(mine.id);
    expect(ids).not.toContain(theirs.id);
    expect(ids).not.toContain(unassigned.id);
  });

  it('journeyman sees own assignments + unassigned, hides others assignments', async () => {
    const tenant = await createTestTenant();
    await createOperator(tenant.id, {
      email: 'owner@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const me = await createOperator(tenant.id, {
      email: 'me@example.com',
      displayName: 'Me',
      status: 'active',
      role: 'journeyman',
    });
    const other = await createOperator(tenant.id, {
      email: 'other@example.com',
      displayName: 'Other',
      status: 'active',
      role: 'journeyman',
    });
    const mine = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.9,
      payload: { to: 'a@b.example' },
      assignedOperatorId: me.id,
    });
    const theirs = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.9,
      payload: { to: 'c@d.example' },
      assignedOperatorId: other.id,
    });
    const unassigned = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.9,
      payload: { to: 'e@f.example' },
    });
    const list = await listPendingActionsForRole(tenant.id, 'journeyman', me.id);
    const ids = list.map((a) => a.id);
    expect(ids).toContain(mine.id);
    expect(ids).toContain(unassigned.id);
    expect(ids).not.toContain(theirs.id);
  });

  it('owner ignores assignment — sees everything in scope', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const tech = await createOperator(tenant.id, {
      email: 'tech@example.com',
      displayName: 'Tech',
      status: 'active',
      role: 'journeyman',
    });
    const techAssigned = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.9,
      payload: { to: 'a@b.example' },
      assignedOperatorId: tech.id,
    });
    const list = await listPendingActionsForRole(tenant.id, 'owner', owner.id);
    expect(list.map((a) => a.id)).toContain(techAssigned.id);
  });
});
