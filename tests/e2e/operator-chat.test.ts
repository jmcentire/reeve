// End-to-end test of the operator chat UI. Real Hono router, real auth
// flow, real Postgres, stub agent transport. Verifies the page renders,
// posting a turn appends to the thread, and the response shows up on
// re-fetch.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryEmailSender } from '../../src/adapters/email/memory.js';
import type { AgentTransport, AgentTurnArgs, AgentTurnResult } from '../../src/agents/runtime.js';
import { closeAuthPool } from '../../src/persistence/auth-pool.js';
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
        text: 'noop response',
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

const uniqueEmail = (label = 'chat') =>
  `${label}-${Math.random().toString(36).slice(2, 10)}@example.invalid`;

async function signUpAndAuthenticate(label: string): Promise<{ cookie: string }> {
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
  return { cookie: `${cookieName}=${cookieValue}` };
}

describe('operator chat HTTP', () => {
  it('GET /operator/chat without auth redirects to /login', async () => {
    const res = await app.request('/operator/chat');
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/login');
  });

  it('renders the chat page with the empty-thread placeholder for a fresh operator', async () => {
    const op = await signUpAndAuthenticate('empty');
    const res = await app.request('/operator/chat', {
      headers: { Cookie: op.cookie },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Talk to Reeve');
    expect(html).toContain('No messages yet');
  });

  it('posting a turn appends operator + agent turns and returns the updated thread', async () => {
    const op = await signUpAndAuthenticate('post');
    transport.responses = [
      {
        toolUses: [],
        text: 'Things look quiet — nothing pending in the queue.',
        stopReason: 'end_turn',
        usage: { inputTokens: 30, outputTokens: 10 },
      },
    ];
    const res = await app.request('/operator/chat/turn', {
      method: 'POST',
      headers: {
        Cookie: op.cookie,
        'Content-Type': 'application/x-www-form-urlencoded',
        // htmx path: return the thread fragment for an in-place swap. (The no-JS
        // native-submit path is a Post/Redirect/Get, covered separately below.)
        'HX-Request': 'true',
      },
      body: new URLSearchParams({ message: 'How are things looking?' }),
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('How are things looking?');
    expect(html).toContain('Things look quiet');

    // Re-fetch the page; the same thread should be there.
    const after = await app.request('/operator/chat', {
      headers: { Cookie: op.cookie },
    });
    const afterHtml = await after.text();
    expect(afterHtml).toContain('How are things looking?');
    expect(afterHtml).toContain('Things look quiet');
  });

  it('works with JS off: a native submit (no HX-Request) persists the turn and 303-redirects to the page', async () => {
    const op = await signUpAndAuthenticate('nojs');
    transport.responses = [
      {
        toolUses: [],
        text: 'Sure — the queue is empty.',
        stopReason: 'end_turn',
        usage: { inputTokens: 5, outputTokens: 5 },
      },
    ];
    // No 'HX-Request' header — simulates the browser's native <form> POST when
    // htmx is unavailable. The composer form carries method="post"/action, so the
    // turn is persisted and the route redirects back to the full page (PRG).
    const res = await app.request('/operator/chat/turn', {
      method: 'POST',
      headers: {
        Cookie: op.cookie,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ message: 'is the queue empty?' }),
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/operator/chat');

    // Following the redirect shows both the operator turn and the agent reply.
    const after = await app.request('/operator/chat', { headers: { Cookie: op.cookie } });
    const afterHtml = await after.text();
    expect(afterHtml).toContain('is the queue empty?');
    expect(afterHtml).toContain('Sure — the queue is empty.');
  });

  it('an empty submission returns the current thread without invoking the agent', async () => {
    const op = await signUpAndAuthenticate('empty-sub');
    const beforeCalls = transport.calls.length;
    const res = await app.request('/operator/chat/turn', {
      method: 'POST',
      headers: {
        Cookie: op.cookie,
        'Content-Type': 'application/x-www-form-urlencoded',
        // htmx path: return the thread fragment for an in-place swap. (The no-JS
        // native-submit path is a Post/Redirect/Get, covered separately below.)
        'HX-Request': 'true',
      },
      body: new URLSearchParams({ message: '   ' }),
    });
    expect(res.status).toBe(200);
    expect(transport.calls.length).toBe(beforeCalls);
  });

  it('renders a customer-profile card when the agent calls render_customer_profile', async () => {
    const op = await signUpAndAuthenticate('render');

    // Seed a customer with a message so the profile has something to show.
    const { findOrCreateCustomerByEmail } = await import(
      '../../src/persistence/customer-emails.js'
    );
    const { createConversation } = await import('../../src/persistence/conversations.js');
    const { insertInboundEmail } = await import('../../src/persistence/messages.js');
    const { getAuthPool } = await import('../../src/persistence/auth-pool.js');
    const { hashToken } = await import('../../src/web/auth/tokens.js');
    const cookieValue = op.cookie.split('=')[1] ?? '';
    const sessionRow = await getAuthPool().query<{ tenant_id: string }>(
      'SELECT tenant_id FROM operator_sessions WHERE token_hash = $1 AND revoked_at IS NULL',
      [hashToken(cookieValue)],
    );
    const tenantId = mustBeDefined(sessionRow.rows[0]?.tenant_id);

    const customer = await findOrCreateCustomerByEmail(
      tenantId as never,
      'bob@cust.example',
      'Bob Customer',
    );
    const conv = await createConversation(tenantId as never, {
      customerId: customer.customerId,
      externalThreadId: 'thr-render-e2e',
      externalThreadVendor: 'google',
    });
    await insertInboundEmail(tenantId as never, {
      conversationId: conv.id,
      customerId: customer.customerId,
      externalId: 'e2e-render-1',
      externalVendor: 'google',
      subject: 'Need a plumber',
      bodyText: 'Sink is leaking.',
      bodyHtml: null,
      inReplyToExternalId: null,
      receivedAt: new Date('2026-04-29T10:00:00Z'),
    });

    transport.responses = [
      {
        toolUses: [
          {
            toolName: 'render_customer_profile',
            input: {
              customerId: customer.customerId,
              summary: 'Bob asked about a leaking sink.',
            },
          },
        ],
        text: null,
        stopReason: 'tool_use',
        usage: { inputTokens: 50, outputTokens: 10 },
      },
    ];
    const res = await app.request('/operator/chat/turn', {
      method: 'POST',
      headers: {
        Cookie: op.cookie,
        'Content-Type': 'application/x-www-form-urlencoded',
        // htmx path: return the thread fragment for an in-place swap. (The no-JS
        // native-submit path is a Post/Redirect/Get, covered separately below.)
        'HX-Request': 'true',
      },
      body: new URLSearchParams({ message: "show me bob's account" }),
    });
    expect(res.status).toBe(200);
    const html = await res.text();

    // The agent's prose summary appears.
    expect(html).toContain('Bob asked about a leaking sink');
    // The card itself rendered: customer name, email, message count, subject.
    expect(html).toContain('Bob Customer');
    expect(html).toContain('bob@cust.example');
    expect(html).toContain('1 message');
    expect(html).toContain('Need a plumber');
  });

  it('records a system turn when the agent transport throws so the operator sees the failure', async () => {
    const op = await signUpAndAuthenticate('fail');
    transport.responses = [];
    // Force a throw by putting nothing on the queue and overriding run.
    const originalRun = transport.run.bind(transport);
    transport.run = async () => {
      throw new Error('LLM provider down');
    };
    try {
      const res = await app.request('/operator/chat/turn', {
        method: 'POST',
        headers: {
          Cookie: op.cookie,
          'Content-Type': 'application/x-www-form-urlencoded',
          // htmx path: the failure system-turn comes back in the thread fragment.
          'HX-Request': 'true',
        },
        body: new URLSearchParams({ message: 'will fail' }),
      });
      const html = await res.text();
      expect(html).toContain('will fail');
      expect(html).toContain('LLM provider down');
    } finally {
      transport.run = originalRun;
    }
  });
});
