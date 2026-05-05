// E2E tests for the agent-friendly sites surface (slice #5).
// Verifies: public /p/:slug renders only when published, JSON-LD
// is present, llms.txt mirrors the same content, owner edit gate
// (owner allowed; non-owner 403), full edit + publish flow.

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

const BASE = 'http://localhost:8084';

class StubTransport implements AgentTransport {
  async run(_args: AgentTurnArgs): Promise<AgentTurnResult> {
    void _args;
    return {
      toolUses: [],
      text: 'ok',
      stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 1 },
    };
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
  emailSender.reset();
});

const uniq = (label: string) =>
  `${label}-${Math.random().toString(36).slice(2, 10)}@example.invalid`;

interface AuthResult {
  readonly cookie: string;
  readonly tenantId: string;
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
    operatorId: op.id,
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

const slug = (label: string) =>
  `${label}-${Math.random().toString(36).slice(2, 8)}`.toLowerCase();

describe('GET /operator/settings/public-profile (edit gate)', () => {
  it('owner can open the editor', async () => {
    const owner = await signUpAndAuthenticate('pp-owner');
    const res = await app.request('/operator/settings/public-profile', {
      headers: { Cookie: owner.cookie },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Public profile');
    expect(html).toContain('Slug');
  });

  it('non-owner gets 403', async () => {
    const owner = await signUpAndAuthenticate('pp-non');
    const jayEmail = uniq('jay-pp');
    await createOperator(owner.tenantId as never, {
      email: jayEmail,
      displayName: 'Jay',
      status: 'active',
      role: 'journeyman',
    });
    const cookie = await loginAs(jayEmail);
    const res = await app.request('/operator/settings/public-profile', {
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(403);
  });
});

describe('Edit + publish flow + public surface', () => {
  it('save draft → public 404 → publish → public renders + llms.txt mirrors', async () => {
    const owner = await signUpAndAuthenticate('pp-flow');
    const mySlug = slug('flow');
    // Save draft.
    const save = await app.request('/operator/settings/public-profile', {
      method: 'POST',
      headers: { Cookie: owner.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        slug: mySlug,
        tagline: 'Plumbing in 60.',
        description: 'We fix it. Same day.',
        hours_text: 'Mon-Fri 8-5',
        services: 'Drain — Same-day\nWater heater',
        faqs: 'Q: How fast?\nA: Same-day.\n\nQ: Cost?\nA: Free quotes.',
        contact_email: 'pp-flow@example.com',
        contact_phone: '+1-555-555-1234',
      }),
    });
    expect(save.status).toBe(200);
    expect(await save.text()).toContain('Saved.');

    // Public path 404 — not yet published.
    const draftPublic = await app.request(`/p/${mySlug}`);
    expect(draftPublic.status).toBe(404);
    const draftLlms = await app.request(`/p/${mySlug}/llms.txt`);
    expect(draftLlms.status).toBe(404);

    // Publish.
    const pub = await app.request('/operator/settings/public-profile/publish', {
      method: 'POST',
      headers: { Cookie: owner.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ action: 'publish' }),
    });
    expect(pub.status).toBe(200);
    expect(await pub.text()).toContain('Published.');

    // Public page renders.
    const livePublic = await app.request(`/p/${mySlug}`);
    expect(livePublic.status).toBe(200);
    const html = await livePublic.text();
    expect(html).toContain('Plumbing in 60.');
    expect(html).toContain('We fix it. Same day.');
    expect(html).toContain('Drain');
    expect(html).toContain('Same-day.'); // FAQ answer
    // JSON-LD <script> tag with the LocalBusiness type embedded.
    expect(html).toContain('application/ld+json');
    expect(html).toContain('"@type":"LocalBusiness"');
    expect(html).toContain('"@type":"FAQPage"');

    // llms.txt mirrors content.
    const llms = await app.request(`/p/${mySlug}/llms.txt`);
    expect(llms.status).toBe(200);
    expect(llms.headers.get('Content-Type')).toContain('text/plain');
    const llmsBody = await llms.text();
    expect(llmsBody).toMatch(/^# .* Plumbing\n/);
    expect(llmsBody).toContain('> Plumbing in 60.');
    expect(llmsBody).toContain('## Services');
    expect(llmsBody).toContain('- Drain: Same-day');
    expect(llmsBody).toContain('## FAQ');
    expect(llmsBody).toContain('### How fast?');

    // Unpublish → public 404 again.
    const un = await app.request('/operator/settings/public-profile/publish', {
      method: 'POST',
      headers: { Cookie: owner.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ action: 'unpublish' }),
    });
    expect(un.status).toBe(200);
    expect(await un.text()).toContain('Unpublished.');
    const stillPublic = await app.request(`/p/${mySlug}`);
    expect(stillPublic.status).toBe(404);
  });

  it('refuses a reserved slug at the edit endpoint', async () => {
    const owner = await signUpAndAuthenticate('pp-reserved');
    const res = await app.request('/operator/settings/public-profile', {
      method: 'POST',
      headers: { Cookie: owner.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ slug: 'admin' }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('reserved');
  });

  it('refuses too-short slug at the edit endpoint', async () => {
    const owner = await signUpAndAuthenticate('pp-short');
    const res = await app.request('/operator/settings/public-profile', {
      method: 'POST',
      headers: { Cookie: owner.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ slug: 'ab' }),
    });
    expect(await res.text()).toMatch(/at least 3 characters/);
  });
});

describe('GET /p/:slug for unknown slug', () => {
  it('returns 404 with a polite page', async () => {
    const res = await app.request('/p/this-does-not-exist');
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('Not found');
  });
});

describe('Canonical-source freshness (staleness fix)', () => {
  it('hours change made via setTenantPublicContact appears on /p/:slug on the next request', async () => {
    const owner = await signUpAndAuthenticate('staleness-fix');
    const mySlug = slug('stale');
    // Save with initial hours.
    await app.request('/operator/settings/public-profile', {
      method: 'POST',
      headers: { Cookie: owner.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        slug: mySlug,
        tagline: 'X',
        hours_text: 'Mon-Fri 8-5',
        contact_phone: '+1-555-001-0001',
      }),
    });
    await app.request('/operator/settings/public-profile/publish', {
      method: 'POST',
      headers: { Cookie: owner.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ action: 'publish' }),
    });
    const before = await app.request(`/p/${mySlug}`);
    expect(await before.text()).toContain('Mon-Fri 8-5');

    // Change hours canonically — bypass the public-profile editor
    // entirely. This simulates any future surface (settings page,
    // operator chat, etc.) updating tenant.hours_text.
    const { setTenantPublicContact } = await import(
      '../../src/persistence/tenants.js'
    );
    await setTenantPublicContact(owner.tenantId as never, {
      hoursText: 'Mon-Sun 24/7',
      contactEmail: null,
      contactPhone: '+1-555-001-0001',
    });

    // /p/:slug reflects the change on the very next request — no
    // re-edit to the public profile required.
    const after = await app.request(`/p/${mySlug}`);
    const html = await after.text();
    expect(html).toContain('Mon-Sun 24/7');
    expect(html).not.toContain('Mon-Fri 8-5');

    // llms.txt mirrors it too.
    const llms = await app.request(`/p/${mySlug}/llms.txt`);
    expect(await llms.text()).toContain('Mon-Sun 24/7');
  });
});
