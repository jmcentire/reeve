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
    expect(html).toContain('Chat with reeve');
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

  it('an empty submission returns the current thread without invoking the agent', async () => {
    const op = await signUpAndAuthenticate('empty-sub');
    const beforeCalls = transport.calls.length;
    const res = await app.request('/operator/chat/turn', {
      method: 'POST',
      headers: {
        Cookie: op.cookie,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ message: '   ' }),
    });
    expect(res.status).toBe(200);
    expect(transport.calls.length).toBe(beforeCalls);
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
