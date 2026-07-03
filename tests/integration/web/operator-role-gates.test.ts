// Role-gate coverage for the destructive / PII / merchant-of-record
// operator surfaces flagged by DeepSec SEQ4 ("missing role gates"):
//   - customers.tsx  — profile / export / delete (owner-only compliance gateway)
//   - tickets.tsx    — create / status / assign (work-action roles only)
//   - stripe-routes  — Connect onboarding (owner-only, merchant of record)
//
// Each newly-gated route must 403 a non-owner (read_only / bookkeeper) and
// let the intended role through. The assign route additionally must refuse an
// owner_id that does not resolve to an operator in the caller's tenant.
//
// Real Postgres, no DB mocks: operators, sessions, tickets, and customers are
// created for real so the role gate and the tenant-scoped owner_id lookup are
// exercised end to end. Auth is injected via a real session-backed AuthContext.

import { Hono } from 'hono';
import { afterAll, describe, expect, it } from 'vitest';
import type { PaymentsConnect } from '../../../src/adapters/payments/interface.js';
import type { Operator, Tenant } from '../../../src/domain/types.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { createCustomer } from '../../../src/persistence/customers.js';
import { createOperator } from '../../../src/persistence/operators.js';
import { createSession, validateSession } from '../../../src/persistence/sessions.js';
import { createTicket } from '../../../src/persistence/tickets.js';
import { getSignet } from '../../../src/signet/stub.js';
import { MemoryObjectStorage } from '../../../src/storage/r2.js';
import type { AuthContext } from '../../../src/web/auth/middleware.js';
import { stripeRoutes } from '../../../src/web/auth/stripe-routes.js';
import { customerRoutes } from '../../../src/web/operator/customers.js';
import { ticketsRoutes } from '../../../src/web/operator/tickets.js';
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

function mount(routes: Hono, auth: AuthContext): Hono {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', auth);
    await next();
  });
  app.route('/', routes);
  return app;
}

function formPost(body: Record<string, string>): RequestInit {
  return {
    method: 'POST',
    body: new URLSearchParams(body),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  };
}

describe('customers.tsx role gate (owner-only compliance gateway)', () => {
  it('403s a read_only operator on profile, export, and delete', async () => {
    const tenant = await createTestTenant();
    await makeOperator(tenant, 'owner', 'owner');
    const reader = await makeOperator(tenant, 'read_only', 'reader');
    const customer = await createCustomer(tenant.id, { displayName: 'Acme' });
    const auth = await authFor(tenant, reader);
    const app = mount(customerRoutes({ storage: new MemoryObjectStorage() }), auth);

    const profile = await app.request(`/operator/customers/${customer.id}`);
    expect(profile.status).toBe(403);
    const exportRes = await app.request(`/operator/customers/${customer.id}/export`);
    expect(exportRes.status).toBe(403);
    const del = await app.request(`/operator/customers/${customer.id}/delete`, { method: 'POST' });
    expect(del.status).toBe(403);
  });

  it('403s a bookkeeper on delete', async () => {
    const tenant = await createTestTenant();
    await makeOperator(tenant, 'owner', 'owner');
    const bookkeeper = await makeOperator(tenant, 'bookkeeper', 'books');
    const customer = await createCustomer(tenant.id, { displayName: 'Acme' });
    const auth = await authFor(tenant, bookkeeper);
    const app = mount(customerRoutes({ storage: new MemoryObjectStorage() }), auth);

    const del = await app.request(`/operator/customers/${customer.id}/delete`, { method: 'POST' });
    expect(del.status).toBe(403);
  });

  it('lets the owner through on profile, export, and delete', async () => {
    const tenant = await createTestTenant();
    const owner = await makeOperator(tenant, 'owner', 'owner');
    const auth = await authFor(tenant, owner);
    const app = mount(customerRoutes({ storage: new MemoryObjectStorage() }), auth);

    const customer = await createCustomer(tenant.id, { displayName: 'Acme' });
    const profile = await app.request(`/operator/customers/${customer.id}`);
    expect(profile.status).toBe(200);
    const exportRes = await app.request(`/operator/customers/${customer.id}/export`);
    expect(exportRes.status).toBe(200);
    const del = await app.request(`/operator/customers/${customer.id}/delete`, { method: 'POST' });
    expect(del.status).toBe(200);
  });
});

describe('customers.tsx list + storage-optional decoupling', () => {
  it('lists customers for the owner with NO object storage configured', async () => {
    const tenant = await createTestTenant();
    const owner = await makeOperator(tenant, 'owner', 'owner');
    await createCustomer(tenant.id, { displayName: 'Acme Roster' });
    // customerRoutes() with no storage — the roster + profile must still mount.
    const app = mount(customerRoutes(), await authFor(tenant, owner));

    const res = await app.request('/operator/customers');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Acme Roster');
  });

  it('403s a read_only operator on the customers list', async () => {
    const tenant = await createTestTenant();
    await makeOperator(tenant, 'owner', 'owner');
    const reader = await makeOperator(tenant, 'read_only', 'reader');
    const app = mount(customerRoutes(), await authFor(tenant, reader));

    const res = await app.request('/operator/customers');
    expect(res.status).toBe(403);
  });

  it('serves a customer profile with NO object storage (view decoupled from R2)', async () => {
    const tenant = await createTestTenant();
    const owner = await makeOperator(tenant, 'owner', 'owner');
    const customer = await createCustomer(tenant.id, { displayName: 'Acme View' });
    const app = mount(customerRoutes(), await authFor(tenant, owner));

    const res = await app.request(`/operator/customers/${customer.id}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Acme View');
    // Storage absent → the export/delete controls are hidden (degraded, not 404).
    expect(html).not.toContain(`/operator/customers/${customer.id}/export`);
  });

  it('export + delete degrade to 501 (not 404) when object storage is absent', async () => {
    const tenant = await createTestTenant();
    const owner = await makeOperator(tenant, 'owner', 'owner');
    const customer = await createCustomer(tenant.id, { displayName: 'Acme NoR2' });
    const app = mount(customerRoutes(), await authFor(tenant, owner));

    const exportRes = await app.request(`/operator/customers/${customer.id}/export`);
    expect(exportRes.status).toBe(501);
    const del = await app.request(`/operator/customers/${customer.id}/delete`, { method: 'POST' });
    expect(del.status).toBe(501);
  });
});

describe('tickets.tsx role gate (work-action roles) + owner_id validation', () => {
  it('403s a read_only operator on create, status, and assign', async () => {
    const tenant = await createTestTenant();
    await makeOperator(tenant, 'owner', 'owner');
    const reader = await makeOperator(tenant, 'read_only', 'reader');
    const ticket = await createTicket(tenant.id, { title: 'Follow up' });
    const app = mount(ticketsRoutes(), await authFor(tenant, reader));

    const create = await app.request('/operator/tickets', formPost({ title: 'New' }));
    expect(create.status).toBe(403);
    const status = await app.request(
      `/operator/tickets/${ticket.id}/status`,
      formPost({ status: 'in_progress' }),
    );
    expect(status.status).toBe(403);
    const assign = await app.request(`/operator/tickets/${ticket.id}/assign`, formPost({}));
    expect(assign.status).toBe(403);
  });

  it('403s a bookkeeper on create', async () => {
    const tenant = await createTestTenant();
    await makeOperator(tenant, 'owner', 'owner');
    const bookkeeper = await makeOperator(tenant, 'bookkeeper', 'books');
    const app = mount(ticketsRoutes(), await authFor(tenant, bookkeeper));

    const create = await app.request('/operator/tickets', formPost({ title: 'New' }));
    expect(create.status).toBe(403);
  });

  it('lets a journeyman create, transition, and self-assign a ticket', async () => {
    const tenant = await createTestTenant();
    await makeOperator(tenant, 'owner', 'owner');
    const journeyman = await makeOperator(tenant, 'journeyman', 'jrny');
    const app = mount(ticketsRoutes(), await authFor(tenant, journeyman));

    const create = await app.request('/operator/tickets', formPost({ title: 'Parts order' }));
    expect(create.status).toBe(302);

    const ticket = await createTicket(tenant.id, { title: 'Existing' });
    const status = await app.request(
      `/operator/tickets/${ticket.id}/status`,
      formPost({ status: 'in_progress' }),
    );
    expect(status.status).toBe(200);

    const assign = await app.request(`/operator/tickets/${ticket.id}/assign`, formPost({}));
    expect(assign.status).toBe(200);
  });

  it('assign accepts an operator in the same tenant', async () => {
    const tenant = await createTestTenant();
    const owner = await makeOperator(tenant, 'owner', 'owner');
    const teammate = await makeOperator(tenant, 'journeyman', 'mate');
    const ticket = await createTicket(tenant.id, { title: 'Assign me' });
    const app = mount(ticketsRoutes(), await authFor(tenant, owner));

    const assign = await app.request(
      `/operator/tickets/${ticket.id}/assign`,
      formPost({ owner_id: teammate.id }),
    );
    expect(assign.status).toBe(200);
  });

  it('assign rejects a foreign-tenant operator id (404, not written)', async () => {
    const tenantA = await createTestTenant('tenant-a');
    const owner = await makeOperator(tenantA, 'owner', 'owner');
    const ticket = await createTicket(tenantA.id, { title: 'Cross-tenant target' });

    const tenantB = await createTestTenant('tenant-b');
    const foreign = await makeOperator(tenantB, 'journeyman', 'foreign');

    const app = mount(ticketsRoutes(), await authFor(tenantA, owner));
    const assign = await app.request(
      `/operator/tickets/${ticket.id}/assign`,
      formPost({ owner_id: foreign.id }),
    );
    expect(assign.status).toBe(404);
  });

  it('assign rejects a malformed operator id (400)', async () => {
    const tenant = await createTestTenant();
    const owner = await makeOperator(tenant, 'owner', 'owner');
    const ticket = await createTicket(tenant.id, { title: 'Bad id' });
    const app = mount(ticketsRoutes(), await authFor(tenant, owner));

    const assign = await app.request(
      `/operator/tickets/${ticket.id}/assign`,
      formPost({ owner_id: 'not-a-uuid' }),
    );
    expect(assign.status).toBe(400);
  });
});

describe('stripe-routes.tsx role gate (owner-only Connect onboarding)', () => {
  const paymentsStub: PaymentsConnect = {
    async createConnectedAccount({ email }) {
      return {
        id: 'acct_test',
        email,
        chargesEnabled: false,
        payoutsEnabled: false,
        detailsSubmitted: false,
        requirementsCurrentlyDue: [],
      };
    },
    async retrieveAccount(id) {
      return {
        id,
        email: null,
        chargesEnabled: true,
        payoutsEnabled: true,
        detailsSubmitted: true,
        requirementsCurrentlyDue: [],
      };
    },
    async createOnboardingLink() {
      return {
        url: 'https://connect.stripe.test/onboard',
        expiresAt: new Date(Date.now() + 3_600_000),
      };
    },
  };

  function stripeApp(auth: AuthContext): Hono {
    return mount(
      stripeRoutes({
        paymentsConnect: paymentsStub,
        signet: getSignet(),
        baseUrl: 'http://localhost',
      }),
      auth,
    );
  }

  it('403s a read_only operator on connect, refresh, and return', async () => {
    const tenant = await createTestTenant();
    await makeOperator(tenant, 'owner', 'owner');
    const reader = await makeOperator(tenant, 'read_only', 'reader');
    const app = stripeApp(await authFor(tenant, reader));

    const connect = await app.request('/auth/stripe/connect', { method: 'POST' });
    expect(connect.status).toBe(403);
    const refresh = await app.request('/auth/stripe/refresh');
    expect(refresh.status).toBe(403);
    const ret = await app.request('/auth/stripe/return');
    expect(ret.status).toBe(403);
  });

  it('403s a bookkeeper on connect', async () => {
    const tenant = await createTestTenant();
    await makeOperator(tenant, 'owner', 'owner');
    const bookkeeper = await makeOperator(tenant, 'bookkeeper', 'books');
    const app = stripeApp(await authFor(tenant, bookkeeper));

    const connect = await app.request('/auth/stripe/connect', { method: 'POST' });
    expect(connect.status).toBe(403);
  });

  it('lets the owner start Connect onboarding (redirect, not 403)', async () => {
    const tenant = await createTestTenant();
    const owner = await makeOperator(tenant, 'owner', 'owner');
    const app = stripeApp(await authFor(tenant, owner));

    const connect = await app.request('/auth/stripe/connect', { method: 'POST' });
    expect(connect.status).toBe(302);
    expect(connect.headers.get('location')).toBe('https://connect.stripe.test/onboard');
  });
});
