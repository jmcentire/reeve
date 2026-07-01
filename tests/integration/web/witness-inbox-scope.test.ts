// SEQ5 — the /operator/witness inbox must be tenant-scoped. witness_decisions
// is a GLOBAL (non-RLS) table and mirror.ts mirrors EVERY tenant's pending
// action into it, so authorizing reads by ROLE alone leaks every tenant's open
// decisions to any operator holding the role. These tests pin the fix: a normal
// operator sees only their own tenant's decisions, while the deliberate
// platform-admin alarm-page path stays cross-tenant.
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

describe('GET /operator/witness is tenant-scoped (SEQ5)', () => {
  it('hides another tenant open decision from a normal operator', async () => {
    const tenantA = await createTestTenant('tenantA');
    const tenantB = await createTestTenant('tenantB');
    const opA = await makeOperator(tenantA, 'owner');

    const ownDecision = await openReviewDecision(tenantA.id);
    const foreignDecision = await openReviewDecision(tenantB.id);

    const res = await mount(await authFor(tenantA, opA)).request('/operator/witness');
    expect(res.status).toBe(200);
    const body = await res.text();

    expect(body).toContain(idPrefix(ownDecision));
    expect(body).not.toContain(idPrefix(foreignDecision));
  });

  it('keeps the platform-admin alarm-page path cross-tenant while still scoping reviews', async () => {
    const tenantA = await createTestTenant('tenantA');
    const tenantB = await createTestTenant('tenantB');
    const admin = await makeOperator(tenantA, 'owner', PLATFORM_ADMIN_EMAIL);

    const ownReview = await openReviewDecision(tenantA.id);
    const foreignReview = await openReviewDecision(tenantB.id);
    const alarmPage = await openAlarmPageDecision();

    const res = await mount(await authFor(tenantA, admin)).request('/operator/witness');
    expect(res.status).toBe(200);
    const body = await res.text();

    // Platform-global alarm page: still visible cross-tenant to the admin.
    expect(body).toContain(idPrefix(alarmPage));
    // Own-tenant review: visible.
    expect(body).toContain(idPrefix(ownReview));
    // Foreign-tenant review: still scoped out, even for a platform admin.
    expect(body).not.toContain(idPrefix(foreignReview));
  });

  it('does not show a non-admin the alarm-page decision at all', async () => {
    const tenantA = await createTestTenant('tenantA');
    const opA = await makeOperator(tenantA, 'owner');

    const alarmPage = await openAlarmPageDecision();

    const res = await mount(await authFor(tenantA, opA)).request('/operator/witness');
    const body = await res.text();
    expect(body).not.toContain(idPrefix(alarmPage));
  });
});
