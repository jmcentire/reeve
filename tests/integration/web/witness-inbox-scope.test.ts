// The general /operator/witness inbox is RETIRED (the two-surface operator-UI
// collapse): it only ever mirrored reeve.action.review decisions and linked back
// to the review queue, so it now redirects — a platform admin to /operator/alarms
// (so old P1-alarm email links resolve), everyone else to /operator/review-queue
// ("To Do"). The former SEQ5 cross-tenant leak (review decisions listed by role
// alone) is therefore closed by construction: review decisions are no longer
// listed on any operator surface here. The ONE remaining capability — acknowledging
// a platform alarm page (kind reeve.alarm.page, PLATFORM-scoped, no tenant_id) —
// lives on the platform-admin-only /operator/alarms surface, which lists ONLY
// alarm-page decisions and is closed to non-admins.
//
// Real Postgres, no DB mocks: operators, sessions, and witness decisions are
// created for real against the pg-backed DecisionStore the route reads.

import { randomUUID } from 'node:crypto';
import { createWitness, setStore } from '@stack/witness';
import { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ALARM_PAGE_WITNESS_KIND,
  ALARM_PAGE_WITNESS_ROLE,
} from '../../../src/alarms/page-operator.js';
import type { Operator, Tenant } from '../../../src/domain/types.js';
import { reevePgWitnessStore } from '../../../src/observability/witness/store.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { createOperator } from '../../../src/persistence/operators.js';
import { createSession, validateSession } from '../../../src/persistence/sessions.js';
import type { AuthContext } from '../../../src/web/auth/middleware.js';
import { witnessInboxRoutes } from '../../../src/web/operator/witness-inbox.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
  withPrivilegedClient,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

// Matches tests/setup-env.ts REEVE_PLATFORM_ADMIN_EMAILS so the route's
// isPlatformAdminEmail() admits an operator created with this exact address.
const PLATFORM_ADMIN_EMAIL = 'platform-admin@reeve.test';

beforeEach(async () => {
  // Deterministically re-assert the pg-backed DecisionStore. Other integration
  // files call __resetInMemoryStore(), which SWAPS the global store to a fresh
  // in-memory one; without this the route + askAsync below would silently run
  // against in-memory state instead of real Postgres.
  setStore(reevePgWitnessStore);
  // witness_decisions is a global (no tenant_id) table, so the fixture cleanup
  // (which keys on tenant_id) never touches it — wipe it explicitly.
  await withPrivilegedClient((c) => c.query('TRUNCATE TABLE witness_decisions'));
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

const uniqueEmail = (label = 'op') =>
  `${label}-${Math.random().toString(36).slice(2, 10)}@example.invalid`;

async function makeOperator(
  tenant: Tenant,
  role: Operator['role'],
  email: string = uniqueEmail(),
): Promise<Operator> {
  return createOperator(tenant.id, {
    email,
    displayName: `${role} operator`,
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
  app.route('/', witnessInboxRoutes());
  return app;
}

// A standalone witness handle writing to the same global pg-backed store the
// route reads. Mirrors mirror.ts: input carries tenant_id for review decisions.
const witness = createWitness({ policies: {} });

async function openReviewDecision(tenantId: string): Promise<string> {
  return witness.askAsync(
    {
      kind: 'reeve.action.review',
      input: {
        tenant_id: tenantId,
        action_id: randomUUID(),
        action_type: 'send_email_reply',
        review_class: 'standard',
      },
      responseShape: {
        type: 'object',
        properties: { approved: { type: 'boolean' } },
        required: ['approved'],
      },
      authorizedRoles: ['owner', 'master', 'journeyman', 'apprentice', 'bookkeeper'],
      surfaces: ['inbox'],
      timeoutMs: 24 * 60 * 60_000,
    },
    () => undefined,
  );
}

async function openAlarmPageDecision(): Promise<string> {
  return witness.askAsync(
    {
      kind: ALARM_PAGE_WITNESS_KIND,
      input: {
        operation_id: randomUUID(),
        alarm_id: 'stack.taint_violation_observed',
        description: 'test alarm page',
        observed_value: 1,
      },
      responseShape: {
        type: 'object',
        properties: { decision: { const: 'approved' } },
        required: ['decision'],
      },
      authorizedRoles: [ALARM_PAGE_WITNESS_ROLE],
      surfaces: ['inbox'],
      timeoutMs: 5 * 60_000,
    },
    () => undefined,
  );
}

const idPrefix = (id: string) => id.slice(0, 8);

describe('/operator/witness redirects; /operator/alarms is the platform-admin ack surface', () => {
  it('redirects a normal operator from /operator/witness to their To Do queue', async () => {
    const tenantA = await createTestTenant('tenantA');
    const opA = await makeOperator(tenantA, 'owner');
    const res = await mount(await authFor(tenantA, opA)).request('/operator/witness');
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/operator/review-queue');
  });

  it('redirects a platform admin from /operator/witness to /operator/alarms', async () => {
    const tenantA = await createTestTenant('tenantA');
    const admin = await makeOperator(tenantA, 'owner', PLATFORM_ADMIN_EMAIL);
    const res = await mount(await authFor(tenantA, admin)).request('/operator/witness');
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/operator/alarms');
  });

  it('shows a platform admin the open alarm page — and never a review decision — on /operator/alarms', async () => {
    const tenantA = await createTestTenant('tenantA');
    const admin = await makeOperator(tenantA, 'owner', PLATFORM_ADMIN_EMAIL);

    const alarmPage = await openAlarmPageDecision();
    // A review decision (ordinary tenant work) must never surface on the alarm
    // surface — the kind filter keeps it out even though the admin holds a role.
    const review = await openReviewDecision(tenantA.id);

    const res = await mount(await authFor(tenantA, admin)).request('/operator/alarms');
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain(idPrefix(alarmPage));
    expect(body).toContain('Acknowledge alarm');
    expect(body).not.toContain(idPrefix(review));
  });

  it('bounces a non-admin off /operator/alarms without disclosing the alarm', async () => {
    const tenantA = await createTestTenant('tenantA');
    const opA = await makeOperator(tenantA, 'owner');
    const alarmPage = await openAlarmPageDecision();

    const res = await mount(await authFor(tenantA, opA)).request('/operator/alarms');
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/operator/review-queue');
    // Followed no-render: the redirect body must not carry the alarm id either.
    expect(await res.text()).not.toContain(idPrefix(alarmPage));
  });

  it('lets a platform admin acknowledge an alarm page; a non-admin gets 404', async () => {
    const tenantA = await createTestTenant('tenantA');
    const admin = await makeOperator(tenantA, 'owner', PLATFORM_ADMIN_EMAIL);
    // A second operator in the same tenant must NOT be an owner
    // (operators_one_owner_per_tenant); a journeyman is a fine non-admin here.
    const opA = await makeOperator(tenantA, 'journeyman');

    const alarmPage = await openAlarmPageDecision();

    // Non-admin cannot acknowledge — 404, existence not disclosed.
    const denied = await mount(await authFor(tenantA, opA)).request(
      `/operator/alarms/${alarmPage}/acknowledge`,
      { method: 'POST' },
    );
    expect(denied.status).toBe(404);

    // Platform admin acknowledges → redirect back to the alarm surface.
    const ack = await mount(await authFor(tenantA, admin)).request(
      `/operator/alarms/${alarmPage}/acknowledge`,
      { method: 'POST' },
    );
    expect(ack.status).toBe(302);
    expect(ack.headers.get('Location')).toBe('/operator/alarms');

    // Now resolved: it no longer appears among the open alarms.
    const after = await mount(await authFor(tenantA, admin)).request('/operator/alarms');
    expect(await after.text()).not.toContain(idPrefix(alarmPage));
  });
});
