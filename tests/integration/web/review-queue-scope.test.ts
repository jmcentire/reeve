// Assignment-scope coverage for the review-queue item-level endpoints
// (DeepSec SEQ4). The list route (listPendingActionsForRole) narrows a
// pending queue by per-operator assignment: an apprentice sees only actions
// assigned to them; a journeyman sees work actions assigned to them OR
// unassigned. Before the fix the item-level endpoints (GET :id, edit-form,
// approve, reject, edit) enforced only category authority, so an apprentice
// could view AND approve/reject/edit an action assigned to a DIFFERENT
// operator by hitting its id directly — escaping their queue scope. These
// tests pin the item-level endpoints to the same narrowing.
//
// Real Postgres, no DB mocks: operators, sessions, and actions are created
// for real; auth is injected via a real session-backed AuthContext.

import { Hono } from 'hono';
import { afterAll, describe, expect, it } from 'vitest';
import type { Operator, Tenant } from '../../../src/domain/types.js';
import { createAction } from '../../../src/persistence/actions.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { createOperator } from '../../../src/persistence/operators.js';
import { createSession, validateSession } from '../../../src/persistence/sessions.js';
import type { AuthContext } from '../../../src/web/auth/middleware.js';
import { reviewQueueRoutes } from '../../../src/web/operator/review-queue.js';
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

const uniqueEmail = (label = 'op') =>
  `${label}-${Math.random().toString(36).slice(2, 10)}@example.invalid`;

async function makeOperator(
  tenant: Tenant,
  role: Operator['role'],
  label: string,
): Promise<Operator> {
  return createOperator(tenant.id, {
    email: uniqueEmail(label),
    displayName: `${label} operator`,
    status: 'active',
    role,
  });
}

async function authFor(tenant: Tenant, operator: Operator): Promise<AuthContext> {
  const created = await createSession({ operatorId: operator.id, tenantId: tenant.id });
  const session = await validateSession(created.token);
  if (!session) throw new Error('failed to create test session');
  return { session, operator, tenantId: tenant.id };
}

function mount(auth: AuthContext): Hono {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', auth);
    await next();
  });
  app.route('/', reviewQueueRoutes());
  return app;
}

async function makeWorkAction(tenant: Tenant, assignedTo: Operator | null) {
  return createAction(tenant.id, {
    proposedBy: 'receptionist',
    actionType: 'send_email_reply',
    reviewClass: 'standard',
    confidence: 0.9,
    payload: { to: 'c@example.invalid', subject: 'Re: hi', body: 'Draft reply.' },
    assignedOperatorId: assignedTo ? assignedTo.id : null,
  });
}

describe('review-queue item-level endpoints honor apprentice assignment scope', () => {
  it('hides an action assigned to another apprentice from a non-assignee', async () => {
    const tenant = await createTestTenant();
    await makeOperator(tenant, 'owner', 'owner');
    const appA = await makeOperator(tenant, 'apprentice', 'appA');
    const appB = await makeOperator(tenant, 'apprentice', 'appB');
    const action = await makeWorkAction(tenant, appA);

    const asB = mount(await authFor(tenant, appB));
    expect((await asB.request(`/operator/actions/${action.id}`)).status).toBe(404);

    const asA = mount(await authFor(tenant, appA));
    expect((await asA.request(`/operator/actions/${action.id}`)).status).toBe(200);
  });

  it('owner sees any action regardless of assignment', async () => {
    const tenant = await createTestTenant();
    const owner = await makeOperator(tenant, 'owner', 'owner');
    const appA = await makeOperator(tenant, 'apprentice', 'appA');
    const action = await makeWorkAction(tenant, appA);

    const asOwner = mount(await authFor(tenant, owner));
    expect((await asOwner.request(`/operator/actions/${action.id}`)).status).toBe(200);
  });

  it('refuses edit-form and approve for an apprentice outside the assignment', async () => {
    const tenant = await createTestTenant();
    await makeOperator(tenant, 'owner', 'owner');
    const appA = await makeOperator(tenant, 'apprentice', 'appA');
    const appB = await makeOperator(tenant, 'apprentice', 'appB');
    const action = await makeWorkAction(tenant, appA);

    const asB = mount(await authFor(tenant, appB));
    expect((await asB.request(`/operator/actions/${action.id}/edit-form`)).status).toBe(403);
    expect(
      (await asB.request(`/operator/actions/${action.id}/approve`, { method: 'POST' })).status,
    ).toBe(403);
    expect(
      (await asB.request(`/operator/actions/${action.id}/reject`, { method: 'POST' })).status,
    ).toBe(403);
  });

  it('allows the assigned apprentice to open the edit-form and approve', async () => {
    const tenant = await createTestTenant();
    await makeOperator(tenant, 'owner', 'owner');
    const appA = await makeOperator(tenant, 'apprentice', 'appA');
    const action = await makeWorkAction(tenant, appA);

    const asA = mount(await authFor(tenant, appA));
    expect((await asA.request(`/operator/actions/${action.id}/edit-form`)).status).toBe(200);
    // htmx path (HX-Request) returns the resolved fragment with 200; the no-JS
    // path 303-redirects instead (covered in the e2e no-JS test). Either proves
    // the assigned apprentice is ALLOWED to approve — the scope check passed.
    expect(
      (
        await asA.request(`/operator/actions/${action.id}/approve`, {
          method: 'POST',
          headers: { 'HX-Request': 'true' },
        })
      ).status,
    ).toBe(200);
  });
});

describe('review-queue item-level endpoints honor journeyman assignment scope', () => {
  it('hides a work action assigned to another operator from a journeyman', async () => {
    const tenant = await createTestTenant();
    await makeOperator(tenant, 'owner', 'owner');
    const appA = await makeOperator(tenant, 'apprentice', 'appA');
    const journeyman = await makeOperator(tenant, 'journeyman', 'jrny');
    const action = await makeWorkAction(tenant, appA);

    const asJ = mount(await authFor(tenant, journeyman));
    expect((await asJ.request(`/operator/actions/${action.id}`)).status).toBe(404);
  });

  it('shows an unassigned work action to a journeyman (shared-operations queue)', async () => {
    const tenant = await createTestTenant();
    await makeOperator(tenant, 'owner', 'owner');
    const journeyman = await makeOperator(tenant, 'journeyman', 'jrny');
    const action = await makeWorkAction(tenant, null);

    const asJ = mount(await authFor(tenant, journeyman));
    expect((await asJ.request(`/operator/actions/${action.id}`)).status).toBe(200);
  });
});
