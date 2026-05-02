// End-to-end test of the role catalog operator page. Owner-only;
// drives the same Hono app as production with a real session.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryEmailSender } from '../../src/adapters/email/memory.js';
import { closeAuthPool } from '../../src/persistence/auth-pool.js';
import { lookupOperatorByEmail } from '../../src/persistence/operators.js';
import { withTenant } from '../../src/persistence/tenant-context.js';
import {
  ensureOnboardingState,
  recordStepCompletion,
} from '../../src/persistence/tenant-onboarding.js';
import { createAuthFlows } from '../../src/web/auth/flows.js';
import { buildApp } from '../../src/web/server.js';
import { mustBeDefined } from '../_helpers/assertions.js';
import { closeAllPools } from '../integration/_helpers/db-test-fixtures.js';

const BASE = 'http://localhost:8080';

let emailSender: MemoryEmailSender;
let app: ReturnType<typeof buildApp>;

beforeAll(() => {
  emailSender = new MemoryEmailSender();
  const flows = createAuthFlows({ emailSender, baseUrl: BASE });
  app = buildApp({
    emailSender,
    authFlows: flows,
    baseUrl: BASE,
    secureCookies: false,
  });
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

const uniqueEmail = (label = 'rl') =>
  `${label}-${Math.random().toString(36).slice(2, 10)}@example.invalid`;

interface AuthResult {
  readonly cookie: string;
  readonly tenantId: import('../../src/domain/types.js').TenantId;
  readonly operatorId: import('../../src/domain/types.js').OperatorId;
}

async function signUpAndAuthenticate(label: string): Promise<AuthResult> {
  const email = uniqueEmail(label);
  await app.request('/signup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      email,
      business_name: `${label} Plumbing`,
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

  // Look up the operator + tenant the signup created so we can demote
  // them in the role-gating test below. lookupOperatorByEmail uses
  // the auth pool which is tenant-context-bypassing.
  const op = await lookupOperatorByEmail(email);
  if (!op) throw new Error(`no operator row for ${email}`);

  return {
    cookie: `${cookieName}=${cookieValue}`,
    tenantId: op.tenantId,
    operatorId: op.id,
  };
}

describe('GET /operator/roles', () => {
  it('redirects unauthenticated requests to /login', async () => {
    const res = await app.request('/operator/roles');
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/login');
  });

  it('renders the catalog for an owner with all seven roles listed', async () => {
    const op = await signUpAndAuthenticate('owner');
    const res = await app.request('/operator/roles', {
      headers: { Cookie: op.cookie },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toMatch(/Agent roles/);
    // Each role surfaces under its id.
    for (const id of [
      'logistics',
      'onboarder',
      'operator-facing',
      'pricing',
      'receptionist',
      'scheduler',
      'summarizer',
    ]) {
      expect(html, `role id ${id} should appear`).toContain(id);
    }
    // Scheduler's actions surface with their action_type strings.
    expect(html).toContain('book_appointment');
    expect(html).toContain('reschedule_appointment');
    expect(html).toContain('cancel_appointment');
    expect(html).toContain('propose_supply_pickup_run');
    // Review-class pills present.
    expect(html).toContain('sensitive');
    expect(html).toContain('standard');
    // Constraint enforcement labels present.
    expect(html).toContain('phase');
    expect(html).toContain('tenant_policy');
  });

  it("renders a vertical banner with the tenant's archetype after onboarding step 2", async () => {
    const op = await signUpAndAuthenticate('vban');
    // Simulate the onboarder's step 2 having run: record vertical='salon'
    // in step_data so the roles page resolves the archetype.
    await ensureOnboardingState(op.tenantId);
    await recordStepCompletion(op.tenantId, {
      step: 2,
      stepData: { vertical: 'salon', services: ["Women's haircut"] },
      nextStep: 3,
    });
    const res = await app.request('/operator/roles', {
      headers: { Cookie: op.cookie },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Your business profile');
    expect(html).toContain('salon');
    // Multi-resource flag should surface for salon.
    expect(html).toContain('multi-resource');
    // Suggested compliance components surface as pills.
    expect(html).toContain('state_cosmetology_licensing');
  });

  it('renders the catalog without a banner when onboarding step 2 has not run', async () => {
    const op = await signUpAndAuthenticate('nob');
    const res = await app.request('/operator/roles', {
      headers: { Cookie: op.cookie },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    // The page renders, but no business-profile banner.
    expect(html).toMatch(/Agent roles/);
    expect(html).not.toContain('Your business profile');
  });

  it('forbids non-owner roles with 403', async () => {
    const op = await signUpAndAuthenticate('jrny');
    // Demote: signup creates owner; we flip to journeyman so the
    // role-gate trips. Drop the unique-owner index for the duration
    // of the change; in real flows you wouldn't demote the only
    // owner.
    await withTenant(op.tenantId, async (client) => {
      await client.query(`UPDATE operators SET role = 'journeyman' WHERE id = $1`, [op.operatorId]);
    });
    const res = await app.request('/operator/roles', {
      headers: { Cookie: op.cookie },
    });
    expect(res.status).toBe(403);
  });
});
