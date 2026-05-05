// End-to-end test of the team-management surface (slice #2). Drives
// the real Hono app + real Postgres + a MemoryEmailSender. Verifies:
// invite → accept → session; non-owner 403; deactivate; transfer
// ownership; sole-owner protection.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MemoryEmailSender } from '../../src/adapters/email/memory.js';
import type { AgentTransport, AgentTurnArgs, AgentTurnResult } from '../../src/agents/runtime.js';
import { closeAuthPool } from '../../src/persistence/auth-pool.js';
import { lookupOperatorByEmail } from '../../src/persistence/operators.js';
import { createAuthFlows } from '../../src/web/auth/flows.js';
import { buildApp } from '../../src/web/server.js';
import { closeAllPools } from '../integration/_helpers/db-test-fixtures.js';

const BASE = 'http://localhost:8081';

class StubTransport implements AgentTransport {
  responses: AgentTurnResult[] = [];
  async run(_args: AgentTurnArgs): Promise<AgentTurnResult> {
    void _args;
    const next = this.responses.shift();
    if (!next) {
      return {
        toolUses: [],
        text: 'ok',
        stopReason: 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    }
    return next;
  }
}

function mustBeDefined<T>(value: T | undefined | null, label = 'value'): T {
  if (value === undefined || value === null) throw new Error(`${label} was undefined/null`);
  return value;
}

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
    agentTransport: new StubTransport(),
  });
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

beforeEach(() => {
  // Each test reads from the most recent send; resetting keeps reads
  // deterministic across tests when message subjects collide.
  emailSender.reset();
});

const uniq = (label: string) =>
  `${label}-${Math.random().toString(36).slice(2, 10)}@example.invalid`;

interface AuthResult {
  readonly cookie: string;
  readonly tenantId: string;
  readonly operatorEmail: string;
  readonly operatorId: string;
}

async function signUpAndAuthenticate(label: string): Promise<AuthResult> {
  const email = uniq(label);
  await app.request('/signup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      email,
      business_name: `${label} Plumbing`,
      display_name: `${label} Owner`,
    }),
  });
  const sent = mustBeDefined(emailSender.findLastTo(email));
  const tokenMatch = sent.text.match(/token=([A-Za-z0-9_-]+)/);
  const token = mustBeDefined(tokenMatch?.[1]);
  const verifyRes = await app.request(`/auth/verify?token=${encodeURIComponent(token)}`);
  const setCookie = mustBeDefined(verifyRes.headers.get('Set-Cookie'));
  const m = setCookie.match(/^([^=]+)=([^;]+)/);
  const cookieName = mustBeDefined(m?.[1]);
  const cookieValue = mustBeDefined(m?.[2]);
  const op = mustBeDefined(await lookupOperatorByEmail(email));
  return {
    cookie: `${cookieName}=${cookieValue}`,
    tenantId: op.tenantId,
    operatorEmail: email,
    operatorId: op.id,
  };
}

describe('GET /operator/team', () => {
  it('shows the management page to owners', async () => {
    const owner = await signUpAndAuthenticate('teamowner');
    const res = await app.request('/operator/team', { headers: { Cookie: owner.cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Invite a member');
    expect(html).toContain('Active members');
    expect(html).toContain('Transfer ownership');
  });

  it('returns 403 for non-owner roles', async () => {
    // Sign up as owner first, then add a journeyman directly via the
    // persistence layer (no invite flow needed for the 403 test).
    const owner = await signUpAndAuthenticate('teamnonowner');
    const { createOperator } = await import('../../src/persistence/operators.js');
    const journey = await createOperator(owner.tenantId as never, {
      email: uniq('journeyman'),
      displayName: 'Jay',
      status: 'active',
      role: 'journeyman',
    });
    // Acquire a session for the journeyman by issuing them a magic link.
    await app.request('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ email: journey.email }),
    });
    const sent = mustBeDefined(emailSender.findLastTo(journey.email));
    const token = mustBeDefined(sent.text.match(/token=([A-Za-z0-9_-]+)/)?.[1]);
    const verifyRes = await app.request(`/auth/verify?token=${encodeURIComponent(token)}`);
    const setCookie = mustBeDefined(verifyRes.headers.get('Set-Cookie'));
    const m = setCookie.match(/^([^=]+)=([^;]+)/);
    const journeyCookie = `${mustBeDefined(m?.[1])}=${mustBeDefined(m?.[2])}`;
    const res = await app.request('/operator/team', { headers: { Cookie: journeyCookie } });
    expect(res.status).toBe(403);
  });
});

describe('POST /operator/team/invite + /accept-invite/:token', () => {
  it('owner invites journeyman → invitee accepts → lands on /operator/dashboard', async () => {
    const owner = await signUpAndAuthenticate('teaminvite');
    const inviteeEmail = uniq('invitee');

    const inviteRes = await app.request('/operator/team/invite', {
      method: 'POST',
      headers: { Cookie: owner.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        email: inviteeEmail,
        role: 'journeyman',
        display_name: 'Jay Invitee',
      }),
    });
    expect(inviteRes.status).toBe(200);
    const inviteHtml = await inviteRes.text();
    expect(inviteHtml).toContain(`Invite sent to ${inviteeEmail}.`);

    // Invite email captured by MemoryEmailSender.
    const sent = mustBeDefined(emailSender.findLastTo(inviteeEmail));
    const tokenMatch = sent.text.match(/\/accept-invite\/([0-9a-f]+)/);
    const rawToken = mustBeDefined(tokenMatch?.[1]);

    // GET the accept-invite form. Note JSX escapes '&' to '&amp;'.
    const getRes = await app.request(`/accept-invite/${rawToken}`);
    expect(getRes.status).toBe(200);
    const getHtml = await getRes.text();
    expect(getHtml).toContain('Accept invite');
    expect(getHtml).toContain(inviteeEmail);

    // POST acceptance → session + redirect.
    const acceptRes = await app.request(`/accept-invite/${rawToken}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ display_name: 'Jay Confirmed' }),
    });
    expect(acceptRes.status).toBe(302);
    expect(acceptRes.headers.get('Location')).toBe('/operator/dashboard');
    expect(acceptRes.headers.get('Set-Cookie')).toBeTruthy();

    // Operator now exists and can be looked up by email.
    const op = mustBeDefined(await lookupOperatorByEmail(inviteeEmail));
    expect(op.role).toBe('journeyman');
    expect(op.status).toBe('active');
    expect(op.displayName).toBe('Jay Confirmed');

    // Re-using the same accept-invite token fails (single-use).
    const reAcceptRes = await app.request(`/accept-invite/${rawToken}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ display_name: 'Should Not Work' }),
    });
    expect(reAcceptRes.status).toBe(400);
  });

  it('refuses to invite the owner role', async () => {
    const owner = await signUpAndAuthenticate('teaminviteowner');
    const inviteeEmail = uniq('owner-invitee');
    const res = await app.request('/operator/team/invite', {
      method: 'POST',
      headers: { Cookie: owner.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        email: inviteeEmail,
        role: 'owner',
      }),
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toMatch(/cannot be invited|transfer-ownership/i);
  });
});

describe('POST /operator/team/deactivate', () => {
  it('owner deactivates a journeyman', async () => {
    const owner = await signUpAndAuthenticate('teamdeact');
    const { createOperator } = await import('../../src/persistence/operators.js');
    const journey = await createOperator(owner.tenantId as never, {
      email: uniq('deact'),
      displayName: 'Deact Me',
      status: 'active',
      role: 'journeyman',
    });
    const res = await app.request('/operator/team/deactivate', {
      method: 'POST',
      headers: { Cookie: owner.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ operator_id: journey.id }),
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toMatch(/has been deactivated/);
    // lookupOperatorByEmail filters out archived rows, so a null
    // lookup *confirms* the deactivation took effect.
    expect(await lookupOperatorByEmail(journey.email)).toBeNull();
  });

  it('refuses to deactivate the only owner', async () => {
    const owner = await signUpAndAuthenticate('teamdeactsole');
    const res = await app.request('/operator/team/deactivate', {
      method: 'POST',
      headers: { Cookie: owner.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ operator_id: owner.operatorId }),
    });
    const html = await res.text();
    expect(html).toMatch(/Cannot deactivate the only active owner/);
  });
});

describe('POST /operator/team/transfer-ownership', () => {
  it('two-step: first POST shows confirm; second POST executes', async () => {
    const owner = await signUpAndAuthenticate('teamxfer');
    const { createOperator } = await import('../../src/persistence/operators.js');
    const target = await createOperator(owner.tenantId as never, {
      email: uniq('xfertarget'),
      displayName: 'Future Owner',
      status: 'active',
      role: 'journeyman',
    });

    // First POST: no `confirm` field → render confirmation panel.
    const step1 = await app.request('/operator/team/transfer-ownership', {
      method: 'POST',
      headers: { Cookie: owner.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        target_operator_id: target.id,
        demoted_role: 'journeyman',
      }),
    });
    expect(step1.status).toBe(200);
    expect(await step1.text()).toMatch(/Confirm ownership transfer/);

    // Second POST: with confirm=yes → executes.
    const step2 = await app.request('/operator/team/transfer-ownership', {
      method: 'POST',
      headers: { Cookie: owner.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        target_operator_id: target.id,
        demoted_role: 'journeyman',
        confirm: 'yes',
      }),
    });
    expect(step2.status).toBe(200);
    const html = await step2.text();
    expect(html).toMatch(/Ownership transferred/);

    // Verify the new owner.
    const newOwner = mustBeDefined(await lookupOperatorByEmail(target.email));
    expect(newOwner.role).toBe('owner');
    const oldOwner = mustBeDefined(await lookupOperatorByEmail(owner.operatorEmail));
    expect(oldOwner.role).toBe('journeyman');
  });
});
