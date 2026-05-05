// E2E test for the business-analyst surface (slice #4). Verifies
// the route-level role gate (owner + bookkeeper allowed; everyone
// else 403) and that POST /turn produces a saved analysis row
// reachable on the index + the permalink page.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MemoryEmailSender } from '../../src/adapters/email/memory.js';
import type {
  AgentTransport,
  AgentTurnArgs,
  AgentTurnResult,
} from '../../src/agents/runtime.js';
import { closeAuthPool } from '../../src/persistence/auth-pool.js';
import { createOperator, lookupOperatorByEmail } from '../../src/persistence/operators.js';
import { createAuthFlows } from '../../src/web/auth/flows.js';
import { buildApp } from '../../src/web/server.js';
import { closeAllPools } from '../integration/_helpers/db-test-fixtures.js';

const BASE = 'http://localhost:8083';

class StubTransport implements AgentTransport {
  responses: AgentTurnResult[] = [];
  async run(_args: AgentTurnArgs): Promise<AgentTurnResult> {
    void _args;
    const next = this.responses.shift();
    if (!next) {
      return {
        toolUses: [],
        text: 'no scripted response',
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
let transport: StubTransport;

beforeAll(() => {
  emailSender = new MemoryEmailSender();
  transport = new StubTransport();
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

beforeEach(() => {
  emailSender.reset();
  transport.responses = [];
});

const uniq = (label: string) =>
  `${label}-${Math.random().toString(36).slice(2, 10)}@example.invalid`;

interface AuthResult {
  readonly cookie: string;
  readonly tenantId: string;
  readonly operatorId: string;
  readonly email: string;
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
    operatorId: op.id,
    email,
  };
}

async function loginAs(email: string): Promise<string> {
  await app.request('/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email }),
  });
  const sent = mustBeDefined(emailSender.findLastTo(email));
  const token = mustBeDefined(sent.text.match(/token=([A-Za-z0-9_-]+)/)?.[1]);
  const verifyRes = await app.request(`/auth/verify?token=${encodeURIComponent(token)}`);
  const setCookie = mustBeDefined(verifyRes.headers.get('Set-Cookie'));
  const m = setCookie.match(/^([^=]+)=([^;]+)/);
  return `${mustBeDefined(m?.[1])}=${mustBeDefined(m?.[2])}`;
}

describe('GET /operator/analyst', () => {
  it('owner can open the analyst page', async () => {
    const owner = await signUpAndAuthenticate('analyst-own');
    const res = await app.request('/operator/analyst', {
      headers: { Cookie: owner.cookie },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Business analyst');
  });

  it('bookkeeper can open the analyst page', async () => {
    const owner = await signUpAndAuthenticate('analyst-book-owner');
    const bookkeeperEmail = uniq('bookkeeper');
    await createOperator(owner.tenantId as never, {
      email: bookkeeperEmail,
      displayName: 'Book',
      status: 'active',
      role: 'bookkeeper',
    });
    const cookie = await loginAs(bookkeeperEmail);
    const res = await app.request('/operator/analyst', { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
  });

  it('journeyman is refused with 403', async () => {
    const owner = await signUpAndAuthenticate('analyst-jay-owner');
    const jayEmail = uniq('jay');
    await createOperator(owner.tenantId as never, {
      email: jayEmail,
      displayName: 'Jay',
      status: 'active',
      role: 'journeyman',
    });
    const cookie = await loginAs(jayEmail);
    const res = await app.request('/operator/analyst', { headers: { Cookie: cookie } });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('owner-or-bookkeeper');
  });

  it('apprentice is refused with 403', async () => {
    const owner = await signUpAndAuthenticate('analyst-app-owner');
    const appEmail = uniq('app');
    await createOperator(owner.tenantId as never, {
      email: appEmail,
      displayName: 'App',
      status: 'active',
      role: 'apprentice',
    });
    const cookie = await loginAs(appEmail);
    const res = await app.request('/operator/analyst', { headers: { Cookie: cookie } });
    expect(res.status).toBe(403);
  });
});

describe('POST /operator/analyst/turn', () => {
  it('records the agent answer and surfaces it on the index', async () => {
    const owner = await signUpAndAuthenticate('analyst-turn');
    transport.responses.push({
      toolUses: [
        {
          toolName: 'save_analysis',
          input: { answer: 'Queue is empty.' },
        },
      ],
      text: null,
      stopReason: 'tool_use',
      usage: { inputTokens: 1, outputTokens: 1 },
    });
    const post = await app.request('/operator/analyst/turn', {
      method: 'POST',
      headers: {
        Cookie: owner.cookie,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ question: 'How big is the queue?' }),
    });
    expect(post.status).toBe(200);
    const fragment = await post.text();
    expect(fragment).toContain('How big is the queue?');
    expect(fragment).toContain('Queue is empty.');

    // Index reload shows the same.
    const get = await app.request('/operator/analyst', {
      headers: { Cookie: owner.cookie },
    });
    expect(await get.text()).toContain('Queue is empty.');
  });

  it('refuses the POST for a non-eligible role with 403', async () => {
    const owner = await signUpAndAuthenticate('analyst-post403-owner');
    const jayEmail = uniq('jay-post403');
    await createOperator(owner.tenantId as never, {
      email: jayEmail,
      displayName: 'Jay',
      status: 'active',
      role: 'journeyman',
    });
    const cookie = await loginAs(jayEmail);
    const res = await app.request('/operator/analyst/turn', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ question: 'I should not be able to ask' }),
    });
    expect(res.status).toBe(403);
  });
});
