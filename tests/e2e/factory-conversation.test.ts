// End-to-end test of the software-factory PRD-refinement + architecture-
// agreement conversation surface (front half of the founder's pipeline).
//
// Drives the real Hono app the way a browser with JavaScript DISABLED would: a
// magic-link login, a submission created through the intake wizard's first POST,
// then plain form GET/POST requests that carry the CSRF token and 303-redirect
// (PRG) through: reply → agent declares PRD well-defined (gate passes) → propose
// architecture → accept → spec locked. A scripted transport stands in for the
// LLM (never a live API call); it returns the right structured tool call per
// phase by inspecting the tools it is handed.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryEmailSender } from '../../src/adapters/email/memory.js';
import type { AgentTransport, AgentTurnArgs, AgentTurnResult } from '../../src/agents/runtime.js';
import { closeAuthPool } from '../../src/persistence/auth-pool.js';
import { createAuthFlows } from '../../src/web/auth/flows.js';
import { buildApp } from '../../src/web/server.js';
import { mustBeDefined } from '../_helpers/assertions.js';
import { closeAllPools } from '../integration/_helpers/db-test-fixtures.js';

const BASE = 'http://localhost:8080';

// A transport that answers per PHASE by inspecting the tool list, so it is
// robust to any other agent traffic in the app and needs no ordered queue.
class FactoryScriptedTransport implements AgentTransport {
  async run(args: AgentTurnArgs): Promise<AgentTurnResult> {
    const toolNames = new Set(args.tools.map((t) => t.name));
    if (toolNames.has('declare_prd_well_defined')) {
      return {
        toolUses: [
          {
            toolName: 'declare_prd_well_defined',
            input: {
              title: 'SMS opt-out keyword handling',
              problem_statement:
                'Customers who reply STOP still receive outbound messages today, a compliance gap.',
              acceptance_criteria:
                'A customer who replies STOP is suppressed within one message cycle, always.',
              affected_surface: 'the outbound SMS shipper',
              concrete_example:
                'A customer texts STOP at nine and still receives a reminder at nine oh five now.',
              additive_scope:
                'Add a new suppression-list module and a shipper pre-send check; no core files change.',
              narrative: 'Suppress messaging to anyone who opts out.',
            },
          },
        ],
        text: null,
        stopReason: 'tool_use',
        usage: { inputTokens: 10, outputTokens: 5 },
      };
    }
    if (toolNames.has('propose_architecture')) {
      return {
        toolUses: [
          {
            toolName: 'propose_architecture',
            input: {
              overview: 'A new suppression-list module the shipper consults before every send.',
              module_surfaces: [
                { name: 'suppression-list', disposition: 'new', description: 'Stores opt-outs.' },
                {
                  name: 'outbound SMS shipper',
                  disposition: 'composed',
                  description: 'Consults the list at send time.',
                },
              ],
              data_model_deltas: [
                { change: 'new table sms_suppressions', detail: 'tenant-scoped, RLS.' },
              ],
              integrations: [],
              risks: [{ risk: 'queued-send race', mitigation: 'check at send time' }],
            },
          },
        ],
        text: null,
        stopReason: 'tool_use',
        usage: { inputTokens: 10, outputTokens: 5 },
      };
    }
    // Any other agent surface: a harmless no-op reply.
    return {
      toolUses: [],
      text: 'ok',
      stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 1 },
    };
  }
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
    agentTransport: new FactoryScriptedTransport(),
  });
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

const uniqueEmail = (label = 'conv') =>
  `${label}-${Math.random().toString(36).slice(2, 10)}@example.invalid`;

async function signUpOwner(label: string): Promise<{ cookie: string }> {
  const email = uniqueEmail(label);
  await app.request('/signup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      email,
      business_name: `${label} Plumbing`,
      display_name: `${label} Owner`,
    }),
  });
  const sent = mustBeDefined(emailSender.findLastTo(email), 'magic-link email');
  const token = mustBeDefined(sent.text.match(/token=([A-Za-z0-9_-]+)/)?.[1], 'token in email');
  const verifyRes = await app.request(`/auth/verify?token=${encodeURIComponent(token)}`);
  const setCookie = mustBeDefined(verifyRes.headers.get('Set-Cookie'), 'Set-Cookie');
  const m = setCookie.match(/^([^=]+)=([^;]+)/);
  return { cookie: `${mustBeDefined(m?.[1])}=${mustBeDefined(m?.[2])}` };
}

function extractCsrf(html: string): string {
  return mustBeDefined(html.match(/name="csrf"\s+value="([^"]+)"/)?.[1], 'csrf token in form');
}

async function getPage(path: string, cookie: string): Promise<{ status: number; html: string }> {
  const res = await app.request(path, { headers: { Cookie: cookie } });
  return { status: res.status, html: await res.text() };
}

async function postForm(
  path: string,
  cookie: string,
  fields: Record<string, string>,
): Promise<Response> {
  return app.request(path, {
    method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields),
  });
}

// Create a bare submission through the intake wizard's first POST; the
// conversation fills the fields, so no wizard steps are needed here.
async function createSubmission(cookie: string): Promise<string> {
  const start = await getPage('/operator/factory/new', cookie);
  const createRes = await postForm('/operator/factory', cookie, {
    csrf: extractCsrf(start.html),
    kind: 'feature_request',
  });
  expect(createRes.status).toBe(303);
  const loc = mustBeDefined(createRes.headers.get('Location'));
  return mustBeDefined(
    loc.match(/\/operator\/factory\/([^/]+)\/step\/title/)?.[1],
    'submission id',
  );
}

describe('factory conversation surface (no JS PRG)', () => {
  it('drives reply → PRD well-defined → propose → accept → spec locked', async () => {
    const { cookie } = await signUpOwner('conv');
    const id = await createSubmission(cookie);
    const conv = `/operator/factory/${id}/conversation`;

    // The conversation view is a no-JS server-rendered surface.
    const initial = await getPage(conv, cookie);
    expect(initial.status).toBe(200);
    expect(initial.html).toMatch(/method="post"/);
    expect(initial.html).not.toMatch(/hx-(post|get)/);
    expect(initial.html).not.toMatch(/onsubmit=/);
    expect(initial.html).toMatch(/Reply to the agent/i);

    // Reply → the agent declares the PRD well-defined; the gate passes.
    const replyRes = await postForm(`${conv}/reply`, cookie, {
      csrf: extractCsrf(initial.html),
      message: 'I want customers who text STOP to actually stop receiving messages.',
    });
    expect(replyRes.status).toBe(303);
    expect(mustBeDefined(replyRes.headers.get('Location'))).toBe(conv);

    // Now the PRD is ready — the "Propose architecture" affordance appears.
    const ready = await getPage(conv, cookie);
    expect(ready.status).toBe(200);
    expect(ready.html).toMatch(/Propose architecture/i);

    // Propose architecture → status architecture_proposed.
    const proposeRes = await postForm(`${conv}/propose-architecture`, cookie, {
      csrf: extractCsrf(ready.html),
    });
    expect(proposeRes.status).toBe(303);

    const proposed = await getPage(conv, cookie);
    expect(proposed.status).toBe(200);
    expect(proposed.html).toMatch(/Proposed architecture/i);
    expect(proposed.html).toMatch(/suppression-list/);
    expect(proposed.html).toMatch(/Accept architecture/i);

    // Accept → lock the spec; the submission is architecture_agreed.
    const acceptRes = await postForm(`${conv}/accept`, cookie, {
      csrf: extractCsrf(proposed.html),
    });
    expect(acceptRes.status).toBe(303);

    const agreed = await getPage(conv, cookie);
    expect(agreed.status).toBe(200);
    expect(agreed.html).toMatch(/Agreed spec/i);
    // Spec digest (64-hex) is rendered.
    expect(agreed.html).toMatch(/[0-9a-f]{64}/);
    // The submission result page reflects the agreed status.
    const submissionPage = await getPage(`/operator/factory/${id}`, cookie);
    expect(submissionPage.html).toMatch(/architecture_agreed/);
  });

  it('rejects a conversation POST with a bad CSRF token (403)', async () => {
    const { cookie } = await signUpOwner('conv-csrf');
    const id = await createSubmission(cookie);
    const res = await postForm(`/operator/factory/${id}/conversation/reply`, cookie, {
      csrf: 'not-a-valid-token',
      message: 'anything',
    });
    expect(res.status).toBe(403);
  });

  it('redirects unauthenticated visitors away from the conversation', async () => {
    const res = await app.request(
      '/operator/factory/00000000-0000-0000-0000-000000000000/conversation',
    );
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/login');
  });
});
