// End-to-end test of the self-serve SaaS signup + onboarding surface,
// driven through the real Hono app (router, middleware, handlers) against
// real Postgres. No DB mocking.
//
// Proves the slice's invariants:
//   1. POST /saas/signup creates a PENDING tenant + an OWNER operator + a
//      session (Set-Cookie), and redirects into onboarding.
//   2. The signed-up tenant is born status=pending, provisioning_state=
//      unprovisioned (honestly unwired) — NOT active.
//   3. The owner's session lands them in /saas/onboarding, which shows a
//      "pending activation" banner.
//   4. The onboarding envelope step persists the commitment envelope and
//      drives provisioning_state forward (unprovisioned → provisioning).
//   5. The new owner CANNOT activate their own tenant from the SaaS surface
//      — and is NOT a platform admin, so /admin is 404 to them. (The
//      service-level refusal is covered in the integration test; here we
//      assert there is no self-activation surface and the tenant stays
//      pending after onboarding.)
//   6. A pending tenant has NO effective external authority (status gate
//      blocks), so it cannot ship external actions even after onboarding.
//   7. Duplicate-email signup does not create a second tenant.

import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MemoryEmailSender } from '../../src/adapters/email/memory.js';
import { tenantId as toTenantId } from '../../src/domain/types.js';
import { effectiveExternalAuthorityForTenant } from '../../src/jobs/provisioning-service.js';
import { closeAuthPool, getAuthPool } from '../../src/persistence/auth-pool.js';
import { listTenantPolicies } from '../../src/persistence/tenant-policies.js';
import { getTenantById } from '../../src/persistence/tenants.js';
import { createAuthFlows } from '../../src/web/auth/flows.js';
import { buildApp } from '../../src/web/server.js';
import { mustBeDefined } from '../_helpers/assertions.js';
import { closeAllPools, trackTenantForCleanup } from '../integration/_helpers/db-test-fixtures.js';

const BASE = 'http://localhost:8080';

let app: ReturnType<typeof buildApp>;

// Privileged pool to seed the global system_mode singleton fresh+safe so
// scram-readonly middleware doesn't 503 the POSTs (the aggregator is OFF
// under NODE_ENV=test). Mirrors the super-admin-console e2e test.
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
       VALUES ('current', 'safe', '{}'::jsonb, now(), 'saas-signup-e2e')
     ON CONFLICT (id) DO UPDATE
       SET mode = 'safe', stack_state = '{}'::jsonb,
           derived_at = now(), derived_by = 'saas-signup-e2e'`,
  );
}

beforeAll(async () => {
  const emailSender = new MemoryEmailSender();
  const flows = createAuthFlows({ emailSender, baseUrl: BASE });
  app = buildApp({ emailSender, authFlows: flows, baseUrl: BASE, secureCookies: false });
  await seedSafeSystemMode();
});

beforeEach(async () => {
  await seedSafeSystemMode();
});

afterAll(async () => {
  if (seedPool) await seedPool.end();
  await closeAllPools();
  await closeAuthPool();
});

const uniqueEmail = (label = 'saas') =>
  `${label}-${Math.random().toString(36).slice(2, 10)}@example.invalid`;

function extractCookie(setCookie: string): string {
  const m = setCookie.match(/^([^=]+)=([^;]+)/);
  if (!m) throw new Error(`malformed Set-Cookie: ${setCookie}`);
  return `${mustBeDefined(m[1], 'cookie name')}=${mustBeDefined(m[2], 'cookie value')}`;
}

// Find the operator (and its tenant id) for a given email via the
// privileged auth pool — the signup created it server-side and we need its
// tenant to assert lifecycle state. Track the tenant for cleanup.
async function lookupTenantIdForEmail(email: string): Promise<string> {
  const res = await getAuthPool().query<{ tenant_id: string }>(
    'SELECT tenant_id FROM operators WHERE email = $1',
    [email],
  );
  const tid = mustBeDefined(res.rows[0], `operator row for ${email}`).tenant_id;
  trackTenantForCleanup(toTenantId(tid));
  return tid;
}

async function signUp(opts: {
  email: string;
  businessName: string;
  ownerName?: string;
  archetype?: string;
}): Promise<Response> {
  const form = new URLSearchParams({
    email: opts.email,
    business_name: opts.businessName,
    owner_name: opts.ownerName ?? 'Self Serve Owner',
    archetype: opts.archetype ?? 'solo_professional_services',
    timezone: '',
  });
  return app.request('/saas/signup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form,
  });
}

describe('self-serve signup → pending tenant + owner + session', () => {
  it('GET /saas/signup renders the public form with the solo-professional archetype', async () => {
    const res = await app.request('/saas/signup');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toMatch(/start your reeve workspace/i);
    expect(html).toMatch(/solo professional services/i);
    expect(html).toMatch(/pending/i);
  });

  it('POST /saas/signup creates a PENDING tenant + an owner + a session, redirecting to onboarding', async () => {
    const email = uniqueEmail('pending');
    const res = await signUp({ email, businessName: 'Jane Doe Coaching' });

    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/saas/onboarding');

    const setCookie = mustBeDefined(res.headers.get('Set-Cookie'), 'session Set-Cookie');
    expect(setCookie).toMatch(/^reeve_session=/);
    const cookie = extractCookie(setCookie);
    expect(cookie.split('=')[1]?.length ?? 0).toBeGreaterThan(40);

    const tid = await lookupTenantIdForEmail(email);
    const tenant = mustBeDefined(await getTenantById(toTenantId(tid)), 'tenant');
    // The defining invariant: a self-serve signup is born PENDING +
    // unprovisioned, NOT active.
    expect(tenant.status).toBe('pending');
    expect(tenant.provisioningState).toBe('unprovisioned');
    expect(tenant.name).toBe('Jane Doe Coaching');
    expect(tenant.verticalId).toBe('solo_professional_services');

    // The owner operator exists and is the 'owner' role.
    const opRes = await getAuthPool().query<{ role: string; status: string }>(
      'SELECT role, status FROM operators WHERE email = $1',
      [email],
    );
    expect(opRes.rows[0]?.role).toBe('owner');
    expect(opRes.rows[0]?.status).toBe('active');

    // The session cookie authenticates the owner into onboarding (which
    // shows the pending-activation banner), NOT the operator dashboard.
    const onboardingRes = await app.request('/saas/onboarding', { headers: { Cookie: cookie } });
    expect(onboardingRes.status).toBe(200);
    const onboardingHtml = await onboardingRes.text();
    expect(onboardingHtml).toMatch(/pending activation/i);
    expect(onboardingHtml).toMatch(/jane doe coaching/i);
  });

  it('onboarding envelope step persists the commitment envelope and drives provisioning_state forward', async () => {
    const email = uniqueEmail('envelope');
    const signupRes = await signUp({ email, businessName: 'Coastal Consulting' });
    const cookie = extractCookie(mustBeDefined(signupRes.headers.get('Set-Cookie'), 'cookie'));
    const tid = await lookupTenantIdForEmail(email);

    // Submit the commitment envelope: fee floor $150, a service area, no
    // Sundays.
    const envelopeForm = new URLSearchParams({
      fee_floor_dollars: '150',
      service_area: 'Greater Austin, TX',
      remote_allowed: 'on',
      no_sundays: 'on',
    });
    const envRes = await app.request('/saas/onboarding/envelope', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
      body: envelopeForm,
    });
    expect(envRes.status).toBe(302);
    expect(envRes.headers.get('Location')).toBe('/saas/onboarding?step=2');

    // The commitment envelope landed as ENFORCED tenant policies.
    const policies = await listTenantPolicies(toTenantId(tid));
    const byKey = new Map(policies.map((p) => [p.key, p.value]));
    expect(byKey.get('pricing_min_amount')).toMatchObject({ enabled: true, amountCents: 15000 });
    expect(byKey.get('no_sundays')).toMatchObject({ enabled: true });
    expect(byKey.get('service_area')).toMatchObject({
      enabled: true,
      description: 'Greater Austin, TX',
      remoteAllowed: true,
    });

    // Provisioning state machine advanced: unprovisioned → provisioning.
    // It did NOT jump to 'ready' (that is platform/service authority).
    const tenant = mustBeDefined(await getTenantById(toTenantId(tid)), 'tenant');
    expect(tenant.provisioningState).toBe('provisioning');
    // Still PENDING — onboarding never activates.
    expect(tenant.status).toBe('pending');
  });

  it('billing stays an honest stub when platform Stripe billing is not configured', async () => {
    const email = uniqueEmail('billing-stub');
    const signupRes = await signUp({ email, businessName: 'Billing Stub LLC' });
    const cookie = extractCookie(mustBeDefined(signupRes.headers.get('Set-Cookie'), 'cookie'));
    const tid = await lookupTenantIdForEmail(email);

    await app.request('/saas/onboarding/envelope', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
      body: new URLSearchParams({ fee_floor_dollars: '150', service_area: 'Austin, TX' }),
    });

    const billingRes = await app.request('/saas/onboarding/billing', {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    expect(billingRes.status).toBe(200);
    const html = await billingRes.text();
    expect(html).toMatch(/billing is not configured/i);
    expect(html).not.toMatch(/your subscription is starting/i);

    const tenant = mustBeDefined(await getTenantById(toTenantId(tid)), 'tenant');
    expect(tenant.status).toBe('pending');
  });

  it('the freshly-signed-up owner is NOT a platform admin (so cannot reach the activation console)', async () => {
    const email = uniqueEmail('not-admin');
    const signupRes = await signUp({ email, businessName: 'Solo Coach LLC' });
    const cookie = extractCookie(mustBeDefined(signupRes.headers.get('Set-Cookie'), 'cookie'));
    await lookupTenantIdForEmail(email);

    // /admin is the ONLY surface that can activate a tenant. The owner's
    // email is not on REEVE_PLATFORM_ADMIN_EMAILS, so the fail-closed gate
    // returns 404 (existence not disclosed). There is NO self-activation
    // route in the SaaS surface — activation stays gated to platform admin.
    const adminRes = await app.request('/admin', { headers: { Cookie: cookie } });
    expect(adminRes.status).toBe(404);
  });

  it('a pending tenant has NO effective external authority even after onboarding', async () => {
    const email = uniqueEmail('inert');
    const signupRes = await signUp({ email, businessName: 'Keynote Co' });
    const cookie = extractCookie(mustBeDefined(signupRes.headers.get('Set-Cookie'), 'cookie'));
    const tid = await lookupTenantIdForEmail(email);

    // Complete the envelope (drives provisioning → provisioning) so we
    // prove the BLOCK is the status gate, not just "no policies yet".
    await app.request('/saas/onboarding/envelope', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
      body: new URLSearchParams({ fee_floor_dollars: '200', service_area: 'Remote only' }),
    });

    const authority = await effectiveExternalAuthorityForTenant(toTenantId(tid));
    expect(authority.allowed).toBe(false);
    // The FIRST failing dimension is the status gate (pending, not active).
    expect(authority.reason).toBe('status_not_active');
  });

  it('duplicate-email signup does not create a second tenant', async () => {
    const email = uniqueEmail('dup');
    const first = await signUp({ email, businessName: 'First Business' });
    expect(first.status).toBe(302);
    const firstTid = await lookupTenantIdForEmail(email);

    const second = await signUp({ email, businessName: 'Second Business' });
    expect(second.status).toBe(409);
    const dupHtml = await second.text();
    expect(dupHtml).toMatch(/already exists/i);

    // Still exactly one operator + one tenant for that email.
    const opCount = await getAuthPool().query<{ n: string }>(
      'SELECT count(*) AS n FROM operators WHERE email = $1',
      [email],
    );
    expect(Number(opCount.rows[0]?.n)).toBe(1);
    // The tenant id is unchanged (no second tenant minted).
    const stillTid = await getAuthPool().query<{ tenant_id: string }>(
      'SELECT tenant_id FROM operators WHERE email = $1',
      [email],
    );
    expect(stillTid.rows[0]?.tenant_id).toBe(firstTid);
  });

  it('rejects a signup missing the business name', async () => {
    const res = await signUp({ email: uniqueEmail('missing'), businessName: '' });
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/business name is required/i);
  });
});
