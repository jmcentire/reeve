// End-to-end test of the super-admin (platform-admin) console. Drives the
// same Hono app as production, mints real operator sessions via the auth
// flow, and exercises the fail-closed gate + the lifecycle mutations
// against real Postgres.
//
// The platform-admin gate checks a SERVER-PROVISIONED platform_admins row
// (DeepSec SEQ1) — authority is no longer a self-asserted email match. The
// fixture signs up the founder (ADMIN_EMAIL) and then provisions that operator
// into platform_admins via the privileged pool, exactly as ops would. So:
//   - the provisioned founder IS a platform admin;
//   - an operator who signed up with a random email (never provisioned) is
//     NOT, and must get a 404 from /admin (the console's existence is hidden);
//   - an unauthenticated request redirects to /login.

import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MemoryEmailSender } from '../../src/adapters/email/memory.js';
import { tenantId as toTenantId } from '../../src/domain/types.js';
import { closeAuthPool } from '../../src/persistence/auth-pool.js';
import { listEvents } from '../../src/persistence/events.js';
import { createAuthFlows } from '../../src/web/auth/flows.js';
import { buildApp } from '../../src/web/server.js';
import { mustBeDefined } from '../_helpers/assertions.js';
import { closeAllPools } from '../integration/_helpers/db-test-fixtures.js';

const BASE = 'http://localhost:8080';
const ADMIN_EMAIL = 'platform-admin@reeve.test';

let emailSender: MemoryEmailSender;
let app: ReturnType<typeof buildApp>;
// The platform admin authenticates ONCE; the session cookie is valid for
// the whole file. (Signup is for new emails; re-using /signup for the same
// email doesn't re-issue a link. One long-lived session is the realistic
// admin model anyway.)
let adminCookie: string;
let adminBusinessName: string;

// Privileged pool to seed the global system_mode singleton fresh+safe.
// The stack-health aggregator is OFF under NODE_ENV=test, so without this
// the system_mode row is stale and scram-readonly 503s every POST (the
// console's mutations included). Mirrors resetSystemModeSingleton in the
// integration fixtures. Superuser connection so it isn't RLS-gated.
const cleanupConnString =
  process.env.TEST_CLEANUP_DATABASE_URL ??
  'postgres://jmcentire@localhost:5432/reeve_test?sslmode=disable';
let seedPool: pg.Pool | undefined;

async function seedSafeSystemMode(): Promise<void> {
  if (!seedPool) {
    seedPool = new pg.Pool({
      connectionString: cleanupConnString,
      max: 2,
      idleTimeoutMillis: 5_000,
    });
  }
  await seedPool.query(
    `INSERT INTO system_mode (id, mode, stack_state, derived_at, derived_by)
       VALUES ('current', 'safe', '{}'::jsonb, now(), 'super-admin-e2e')
     ON CONFLICT (id) DO UPDATE
       SET mode = 'safe', stack_state = '{}'::jsonb,
           derived_at = now(), derived_by = 'super-admin-e2e'`,
  );
}

// Provision an operator (by its globally-unique email) as a platform admin,
// using the privileged seed pool — mirrors ops/scripts/grant-platform-admin.
// Authority is a server-provisioned platform_admins row (DeepSec SEQ1), so the
// fixture must grant it explicitly rather than relying on an email match.
async function provisionPlatformAdmin(email: string): Promise<void> {
  if (!seedPool) throw new Error('seedPool not initialized');
  await seedPool.query(
    `INSERT INTO platform_admins (operator_id, granted_by, note)
       SELECT id, 'super-admin-e2e', 'e2e fixture' FROM operators WHERE email = $1
     ON CONFLICT (operator_id) DO NOTHING`,
    [email],
  );
}

beforeAll(async () => {
  emailSender = new MemoryEmailSender();
  const flows = createAuthFlows({ emailSender, baseUrl: BASE });
  app = buildApp({ emailSender, authFlows: flows, baseUrl: BASE, secureCookies: false });
  await seedSafeSystemMode();
  adminBusinessName = `Founder Co ${Math.random().toString(36).slice(2, 8)}`;
  const admin = await signUpAndAuthenticate('founder', ADMIN_EMAIL, adminBusinessName);
  adminCookie = admin.cookie;
  // Authority is a provisioned platform_admins row now (not an email match):
  // grant it to the founder operator out-of-band, as ops would.
  await provisionPlatformAdmin(ADMIN_EMAIL);
});

// Re-seed before each test so a long run can't let the singleton age past
// the 60s staleness threshold between tests.
beforeEach(async () => {
  await seedSafeSystemMode();
});

afterAll(async () => {
  if (seedPool) await seedPool.end();
  await closeAllPools();
  await closeAuthPool();
});

const uniqueEmail = (label = 'sa') =>
  `${label}-${Math.random().toString(36).slice(2, 10)}@example.invalid`;

// Sign up + verify a magic link, returning the session cookie. `email`
// lets the caller pin the address so it lands on (or off) the
// platform-admin allowlist.
async function signUpAndAuthenticate(
  label: string,
  email: string,
  businessName = `${label} Plumbing`,
): Promise<{ cookie: string }> {
  await app.request('/signup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      email,
      business_name: businessName,
      display_name: `${label} Operator`,
    }),
  });
  const sent = mustBeDefined(emailSender.findLastTo(email), 'magic-link email');
  const tokenMatch = sent.text.match(/token=([A-Za-z0-9_-]+)/);
  const token = mustBeDefined(tokenMatch?.[1], 'token in email');
  const verifyRes = await app.request(`/auth/verify?token=${encodeURIComponent(token)}`);
  const setCookie = mustBeDefined(verifyRes.headers.get('Set-Cookie'), 'Set-Cookie');
  const m = setCookie.match(/^([^=]+)=([^;]+)/);
  const cookieName = mustBeDefined(m?.[1]);
  const cookieValue = mustBeDefined(m?.[2]);
  return { cookie: `${cookieName}=${cookieValue}` };
}

// Extract the first tenant id from the admin tenant-list HTML. The row
// renders the tenant id in a <p class="font-mono ...">{id}</p> under the
// name link; the link itself carries /admin/tenants/<id>.
function firstTenantId(html: string): string {
  const m = html.match(/\/admin\/tenants\/([0-9a-f-]{36})/);
  return mustBeDefined(m?.[1], 'tenant id in admin list');
}

describe('super-admin console end-to-end', () => {
  it('GET /admin without auth redirects to /login (fail-closed)', async () => {
    const res = await app.request('/admin');
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/login');
  });

  it('GET /admin with JSON Accept and no auth returns 401', async () => {
    const res = await app.request('/admin', { headers: { Accept: 'application/json' } });
    expect(res.status).toBe(401);
  });

  it('a non-admin operator session cannot reach /admin (404, existence hidden)', async () => {
    const op = await signUpAndAuthenticate('nonadmin', uniqueEmail('nonadmin'));
    const res = await app.request('/admin', { headers: { Cookie: op.cookie } });
    expect(res.status).toBe(404);
    const html = await res.text();
    // Must NOT leak the console; no tenant table, no "Platform admin" heading.
    expect(html).not.toMatch(/Platform admin/);
    expect(html).not.toMatch(/Provision tenant/);
  });

  it('a non-admin operator cannot provision a tenant (404)', async () => {
    const op = await signUpAndAuthenticate('nonadmin2', uniqueEmail('nonadmin2'));
    const res = await app.request('/admin/tenants', {
      method: 'POST',
      headers: { Cookie: op.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ name: 'Should Not Exist' }),
    });
    expect(res.status).toBe(404);
  });

  it('an authenticated platform admin sees the tenant list', async () => {
    const res = await app.request('/admin', { headers: { Cookie: adminCookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toMatch(/Platform admin · Tenants/);
    expect(html).toMatch(/Provision tenant/);
    // The admin's own signup tenant (created in beforeAll) appears in the estate.
    expect(html).toContain(adminBusinessName);
  });

  it('provisions a new tenant via POST /admin/tenants (born pending) and lists it', async () => {
    const name = `Provisioned ${Math.random().toString(36).slice(2, 8)}`;
    const res = await app.request('/admin/tenants', {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ name, timezone: 'America/New_York' }),
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    // The swapped table body contains the new tenant; a freshly-minted
    // tenant is pending + unprovisioned, so its external authority is
    // blocked (status_not_active is the first failing dimension).
    expect(html).toContain(name);
    expect(html).toMatch(/pending/);
    expect(html).toMatch(/blocked/);
  });

  it('suspends then resumes a tenant; authority + status reflect each transition', async () => {
    // Provision a tenant, then activate it (resume from pending → active).
    const name = `Cycle ${Math.random().toString(36).slice(2, 8)}`;
    const provRes = await app.request('/admin/tenants', {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ name }),
    });
    const id = firstTenantIdForName(await provRes.text(), name);

    // pending → active via /resume (the row's "Activate" button).
    const resumeRes = await app.request(`/admin/tenants/${id}/resume`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ reason: 'activating for test' }),
    });
    expect(resumeRes.status).toBe(200);
    const activeHtml = await resumeRes.text();
    expect(activeHtml).toMatch(/active/);

    // active → suspended.
    const suspendRes = await app.request(`/admin/tenants/${id}/suspend`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ reason: 'suspending for test' }),
    });
    expect(suspendRes.status).toBe(200);
    const suspendedHtml = await suspendRes.text();
    expect(suspendedHtml).toMatch(/suspended/);
    expect(suspendedHtml).toMatch(/blocked/);

    // suspended → active again.
    const resumeAgain = await app.request(`/admin/tenants/${id}/resume`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ reason: 'resuming for test' }),
    });
    expect(resumeAgain.status).toBe(200);
    expect(await resumeAgain.text()).toMatch(/active/);

    // The lifecycle transitions are audited in the append-only event log.
    const events = await listEvents(toTenantId(id), { eventType: 'tenant_status_changed' });
    expect(events.length).toBeGreaterThanOrEqual(3);
    const actors = events.map((e) => e.actor);
    // Actor is derived from the authenticated admin session, not client input.
    expect(actors.every((a) => a.startsWith('operator:'))).toBe(true);
  });

  it('provision + suspend emit audit events on the tenant', async () => {
    const name = `Audit ${Math.random().toString(36).slice(2, 8)}`;
    const provRes = await app.request('/admin/tenants', {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ name }),
    });
    const id = firstTenantIdForName(await provRes.text(), name);

    // Activate then suspend so a status-change audit event exists.
    await app.request(`/admin/tenants/${id}/resume`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({}),
    });
    await app.request(`/admin/tenants/${id}/suspend`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({}),
    });

    const events = await listEvents(toTenantId(id), { eventType: 'tenant_status_changed' });
    expect(events.length).toBeGreaterThanOrEqual(2);

    // The detail page surfaces the lifecycle audit events.
    const detail = await app.request(`/admin/tenants/${id}`, { headers: { Cookie: adminCookie } });
    expect(detail.status).toBe(200);
    const detailHtml = await detail.text();
    expect(detailHtml).toMatch(/tenant_status_changed/);
    expect(detailHtml).toMatch(/Effective external authority/);
  });

  it('sets billing state via POST /admin/tenants/:id/billing and audits it', async () => {
    const name = `Billing ${Math.random().toString(36).slice(2, 8)}`;
    const provRes = await app.request('/admin/tenants', {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ name }),
    });
    const id = firstTenantIdForName(await provRes.text(), name);

    // A freshly-provisioned tenant defaults to billing_state='none', so move
    // it to 'past_due' to force a real, audited transition.
    const res = await app.request(`/admin/tenants/${id}/billing`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ billing_state: 'past_due' }),
    });
    expect(res.status).toBe(200);
    // The swapped row reflects the new billing state.
    expect(await res.text()).toMatch(/past_due/);

    const events = await listEvents(toTenantId(id), {
      eventType: 'tenant_billing_state_changed',
    });
    expect(events.length).toBeGreaterThanOrEqual(1);
  });

  it('rejects an invalid billing state with 400', async () => {
    const listRes = await app.request('/admin', { headers: { Cookie: adminCookie } });
    const id = firstTenantId(await listRes.text());
    const res = await app.request(`/admin/tenants/${id}/billing`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ billing_state: 'not_a_real_state' }),
    });
    expect(res.status).toBe(400);
  });
});

// Provision swaps the whole table body (newest first). The just-created
// tenant is the first row whose name matches; pull its id from the row's
// detail link nearest that name.
function firstTenantIdForName(tableBodyHtml: string, name: string): string {
  // Rows are <tr id="tenant-<uuid>">…<a href="/admin/tenants/<uuid>">name</a>.
  // The newest tenant is rendered first, so the first /admin/tenants/<id>
  // occurrence corresponds to it. Assert the name is present for safety.
  expect(tableBodyHtml).toContain(name);
  const m = tableBodyHtml.match(/\/admin\/tenants\/([0-9a-f-]{36})/);
  return mustBeDefined(m?.[1], `tenant id for ${name}`);
}
