// End-to-end test of the onboarding chat UI. Real Hono router, real auth
// flow, real Postgres, stub agent transport. Verifies the page renders,
// posting a turn that triggers set_business_name advances the cursor and
// renames the tenant, the step indicator reflects progress, and the
// completed flow redirects to /operator/chat.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryEmailSender } from '../../src/adapters/email/memory.js';
import type { AgentTransport, AgentTurnArgs, AgentTurnResult } from '../../src/agents/runtime.js';
import { closeAuthPool } from '../../src/persistence/auth-pool.js';
import {
  ensureOnboardingState,
  recordStepCompletion,
} from '../../src/persistence/tenant-onboarding.js';
import { getTenantById } from '../../src/persistence/tenants.js';
import { createAuthFlows } from '../../src/web/auth/flows.js';
import { buildApp } from '../../src/web/server.js';
import { mustBeDefined } from '../_helpers/assertions.js';
import { closeAllPools } from '../integration/_helpers/db-test-fixtures.js';

const BASE = 'http://localhost:8080';

class StubTransport implements AgentTransport {
  calls: AgentTurnArgs[] = [];
  responses: AgentTurnResult[];
  constructor(responses: AgentTurnResult[]) {
    this.responses = responses;
  }
  async run(args: AgentTurnArgs): Promise<AgentTurnResult> {
    this.calls.push(args);
    return (
      this.responses.shift() ?? {
        toolUses: [],
        text: 'noop',
        stopReason: 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1 },
      }
    );
  }
}

let emailSender: MemoryEmailSender;
let transport: StubTransport;
let app: ReturnType<typeof buildApp>;

beforeAll(() => {
  emailSender = new MemoryEmailSender();
  transport = new StubTransport([]);
  const flows = createAuthFlows({ emailSender, baseUrl: BASE });
  app = buildApp({
    emailSender,
    authFlows: flows,
    baseUrl: BASE,
    secureCookies: false,
    agentTransport: transport,
  });
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

const uniqueEmail = (label = 'onboard') =>
  `${label}-${Math.random().toString(36).slice(2, 10)}@example.invalid`;

interface AuthResult {
  readonly cookie: string;
  readonly tenantId: string;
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
  const sent = mustBeDefined(emailSender.findLastTo(email));
  const tokenMatch = sent.text.match(/token=([A-Za-z0-9_-]+)/);
  const token = mustBeDefined(tokenMatch?.[1]);
  const verifyRes = await app.request(`/auth/verify?token=${encodeURIComponent(token)}`);
  const setCookie = mustBeDefined(verifyRes.headers.get('Set-Cookie'));
  const m = setCookie.match(/^([^=]+)=([^;]+)/);
  const cookieName = mustBeDefined(m?.[1]);
  const cookieValue = mustBeDefined(m?.[2]);
  // The signup flow created the tenant; we read it via the Hono route's
  // session for the assertions below.
  const meRes = await app.request('/operator/chat', {
    headers: { Cookie: `${cookieName}=${cookieValue}` },
  });
  // Pull tenant id by inspecting the auth pool. Instead, fetch the
  // current operator's row through a privileged path: easier to read
  // the cookie + decode is overkill for a test, so we re-derive from
  // the email -> tenant mapping using lookupOperatorByEmail.
  const { lookupOperatorByEmail } = await import('../../src/persistence/operators.js');
  const op = mustBeDefined(await lookupOperatorByEmail(email));
  void meRes;
  return { cookie: `${cookieName}=${cookieValue}`, tenantId: op.tenantId };
}

describe('onboarding HTTP', () => {
  it('GET /onboarding without auth redirects to /login', async () => {
    const res = await app.request('/onboarding');
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/login');
  });

  it('renders the welcome page with the step indicator at step 1', async () => {
    const auth = await signUpAndAuthenticate('fresh');
    const res = await app.request('/onboarding', { headers: { Cookie: auth.cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Welcome to Reeve');
    expect(html).toContain('1. business name');
    expect(html).toContain('Reeve hasn&#39;t said anything yet');
  });

  it('posting a turn that triggers set_business_name advances the cursor and renames the tenant', async () => {
    const auth = await signUpAndAuthenticate('rename');
    transport.responses = [
      {
        toolUses: [
          {
            toolName: 'set_business_name',
            input: { name: 'Acme Plumbing', summary: 'Got it — Acme Plumbing.' },
          },
        ],
        text: null,
        stopReason: 'tool_use',
        usage: { inputTokens: 20, outputTokens: 10 },
      },
    ];
    const res = await app.request('/onboarding/turn', {
      method: 'POST',
      headers: {
        Cookie: auth.cookie,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ message: 'Acme Plumbing' }),
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Got it — Acme Plumbing');
    // Step 1 done, cursor on step 2.
    expect(html).toMatch(/Step 1 done/);

    const tenant = await getTenantById(auth.tenantId as never);
    expect(tenant?.name).toBe('Acme Plumbing');
  });

  it('full happy-path: signup → / → /onboarding → all steps → /operator/review-queue', async () => {
    const auth = await signUpAndAuthenticate('happy');

    // 1. After signup, '/' should redirect to /onboarding (state pending).
    const home1 = await app.request('/', { headers: { Cookie: auth.cookie } });
    expect(home1.status).toBe(302);
    expect(home1.headers.get('Location')).toBe('/onboarding');

    // 2. Step 1: set_business_name.
    transport.responses = [
      {
        toolUses: [
          {
            toolName: 'set_business_name',
            input: { name: 'Acme Plumbing', summary: 'Got it — Acme Plumbing.' },
          },
        ],
        text: null,
        stopReason: 'tool_use',
        usage: { inputTokens: 10, outputTokens: 5 },
      },
    ];
    let res = await app.request('/onboarding/turn', {
      method: 'POST',
      headers: { Cookie: auth.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ message: 'Acme Plumbing' }),
    });
    expect(res.status).toBe(200);

    // 3. Step 2: record_services.
    transport.responses = [
      {
        toolUses: [
          {
            toolName: 'record_services',
            input: {
              rawText: 'plumbing and drain cleaning',
              services: [
                { name: 'plumbing', description: 'General plumbing.' },
                { name: 'drain_cleaning', description: 'Drain unclogging.' },
              ],
              summary: 'Got plumbing and drains.',
            },
          },
        ],
        text: null,
        stopReason: 'tool_use',
        usage: { inputTokens: 10, outputTokens: 5 },
      },
    ];
    res = await app.request('/onboarding/turn', {
      method: 'POST',
      headers: { Cookie: auth.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ message: 'plumbing and drain cleaning' }),
    });
    expect(res.status).toBe(200);

    // 4. Step 3: record_web_presence.
    transport.responses = [
      {
        toolUses: [
          {
            toolName: 'record_web_presence',
            input: {
              websiteUrl: null,
              currentPhone: '+15035550199',
              businessHours: 'M-F 8-5',
              summary: 'No website is fine.',
            },
          },
        ],
        text: null,
        stopReason: 'tool_use',
        usage: { inputTokens: 10, outputTokens: 5 },
      },
    ];
    res = await app.request('/onboarding/turn', {
      method: 'POST',
      headers: { Cookie: auth.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ message: 'no website, 503-555-0199, M-F 8-5' }),
    });
    expect(res.status).toBe(200);

    // 5. Step 8: complete_onboarding (skips 4-7).
    transport.responses = [
      {
        toolUses: [
          {
            toolName: 'complete_onboarding',
            input: { summary: "OK, you're live. Phase 1 is on." },
          },
        ],
        text: null,
        stopReason: 'tool_use',
        usage: { inputTokens: 10, outputTokens: 5 },
      },
    ];
    res = await app.request('/onboarding/turn', {
      method: 'POST',
      headers: { Cookie: auth.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ message: "I'm ready" }),
    });
    expect(res.status).toBe(200);
    const finalHtml = await res.text();
    expect(finalHtml).toMatch(/Phase 1 is on/);

    // 6. After graduation, '/' should redirect to /operator/dashboard
    // (the morning-summary surface added in v0.5; the review queue is
    // reachable from there).
    const home2 = await app.request('/', { headers: { Cookie: auth.cookie } });
    expect(home2.status).toBe(302);
    expect(home2.headers.get('Location')).toBe('/operator/dashboard');

    // 7. /onboarding should redirect to /operator/chat (already complete).
    const onboard2 = await app.request('/onboarding', { headers: { Cookie: auth.cookie } });
    expect(onboard2.status).toBe(302);
    expect(onboard2.headers.get('Location')).toBe('/operator/chat');
  });

  it('GET /onboarding redirects to /operator/chat when onboarding is already complete', async () => {
    const auth = await signUpAndAuthenticate('done');
    // Force the state to completed by advancing through step 8.
    await ensureOnboardingState(auth.tenantId as never);
    await recordStepCompletion(auth.tenantId as never, {
      step: 8,
      stepData: { final: true },
      nextStep: 8,
    });
    const res = await app.request('/onboarding', { headers: { Cookie: auth.cookie } });
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/operator/chat');
  });
});
