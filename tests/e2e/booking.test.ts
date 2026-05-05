// E2E tests for the public booking surface. Drives the full HTTP
// path: GET form → POST → action visible via persistence → 503 on
// daily ceiling. Also asserts the JSON-LD ReserveAction extension
// on /p/:slug picks up the booking surface.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MemoryEmailSender } from '../../src/adapters/email/memory.js';
import type {
  AgentTransport,
  AgentTurnArgs,
  AgentTurnResult,
} from '../../src/agents/runtime.js';
import { closeAuthPool } from '../../src/persistence/auth-pool.js';
import { lookupOperatorByEmail } from '../../src/persistence/operators.js';
import {
  upsertProfile,
  setProfilePublished,
} from '../../src/persistence/tenant-public-profiles.js';
import { setTenantPublicContact } from '../../src/persistence/tenants.js';
import { createAuthFlows } from '../../src/web/auth/flows.js';
import { _resetBookingRateLimitForTests } from '../../src/web/public/booking.js';
import { buildApp } from '../../src/web/server.js';
import { closeAllPools } from '../integration/_helpers/db-test-fixtures.js';

const BASE = 'http://localhost:8085';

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
  _resetBookingRateLimitForTests();
});

const uniq = (label: string) =>
  `${label}-${Math.random().toString(36).slice(2, 10)}@example.invalid`;

const slug = (label: string) =>
  `${label}-${Math.random().toString(36).slice(2, 8)}`.toLowerCase();

interface PublishedAuth {
  readonly cookie: string;
  readonly tenantId: string;
  readonly slug: string;
}

async function signupAndPublish(label: string, customSlug?: string): Promise<PublishedAuth> {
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
  const token = mustBeDefined(sent.text.match(/token=([A-Za-z0-9_-]+)/)?.[1]);
  const verifyRes = await app.request(`/auth/verify?token=${encodeURIComponent(token)}`);
  const setCookie = mustBeDefined(verifyRes.headers.get('Set-Cookie'));
  const m = setCookie.match(/^([^=]+)=([^;]+)/);
  const cookie = `${mustBeDefined(m?.[1])}=${mustBeDefined(m?.[2])}`;
  const op = mustBeDefined(await lookupOperatorByEmail(email));
  const mySlug = customSlug ?? slug(label);
  await upsertProfile(op.tenantId, {
    slug: mySlug,
    tagline: 'X',
    description: 'D',
    services: [
      { name: 'Drain unclog', description: 'same-day' },
      { name: 'Water heater install', description: '' },
    ],
    faqs: [],
    dismissOnboardingBanner: true,
  });
  await setTenantPublicContact(op.tenantId, {
    hoursText: 'Mon-Fri 8-5',
    contactEmail: 'contact@example.invalid',
    contactPhone: '+1-555-555-1234',
  });
  await setProfilePublished(op.tenantId, true);
  return { cookie, tenantId: op.tenantId, slug: mySlug };
}

describe('GET /book/:slug', () => {
  it('renders the form for a published profile', async () => {
    const auth = await signupAndPublish('book-get');
    const res = await app.request(`/book/${auth.slug}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Request a booking with');
    expect(html).toContain('Drain unclog');
    expect(html).toContain('Water heater install');
    // Honeypot field must be present in the form (hidden but in HTML).
    expect(html).toContain('name="website"');
  });

  it('returns 404 for an unpublished slug', async () => {
    const res = await app.request('/book/this-does-not-exist');
    expect(res.status).toBe(404);
  });
});

describe('POST /book/:slug', () => {
  it('creates a request_appointment action visible to the operator', async () => {
    const auth = await signupAndPublish('book-post');
    const res = await app.request(`/book/${auth.slug}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        service: 'Drain unclog',
        preferred_window_text: 'Tue PM',
        name: 'Jane Customer',
        email: 'jane@example.invalid',
        phone: '',
        notes: 'slow drain',
        website: '',
      }),
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe(`/book/${auth.slug}/thanks`);

    // Operator lands in the review queue and sees the action.
    const queue = await app.request('/operator/review-queue', {
      headers: { Cookie: auth.cookie },
    });
    expect(queue.status).toBe(200);
    const queueHtml = await queue.text();
    expect(queueHtml).toMatch(/request_appointment|booking request/i);
  });

  it('honeypot submission silently lands on the thanks page (no action)', async () => {
    const auth = await signupAndPublish('book-honey');
    const res = await app.request(`/book/${auth.slug}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        service: 'Drain unclog',
        preferred_window_text: 'X',
        name: 'Bot',
        email: 'bot@example.invalid',
        notes: 'spam',
        website: 'http://spam.example/',
      }),
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe(`/book/${auth.slug}/thanks`);
    // Action NOT created — review queue remains empty for this tenant.
    const queue = await app.request('/operator/review-queue', {
      headers: { Cookie: auth.cookie },
    });
    expect((await queue.text()).match(/booking request/i)).toBeNull();
  });

  it('returns 422 with the form re-rendered on missing-name', async () => {
    const auth = await signupAndPublish('book-422');
    const res = await app.request(`/book/${auth.slug}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        service: '',
        name: '',
        email: 'jane@example.invalid',
      }),
    });
    expect(res.status).toBe(422);
    expect(await res.text()).toContain('Please share your name.');
  });

  it('rate-limit blocks the 6th submission within an hour from one IP (429)', async () => {
    const auth = await signupAndPublish('book-rl');
    // Five legitimate-shaped submissions succeed.
    for (let i = 0; i < 5; i += 1) {
      const r = await app.request(`/book/${auth.slug}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          service: '',
          name: `Visitor ${i}`,
          email: `visitor${i}@example.invalid`,
        }),
      });
      expect([303, 200]).toContain(r.status);
    }
    // Sixth gets 429.
    const blocked = await app.request(`/book/${auth.slug}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        service: '',
        name: 'Visitor X',
        email: 'visitorx@example.invalid',
      }),
    });
    expect(blocked.status).toBe(429);
  });
});

describe('JSON-LD + llms.txt advertise the booking surface', () => {
  it('/p/:slug JSON-LD includes a ReserveAction pointing at /book/:slug', async () => {
    const auth = await signupAndPublish('book-jsonld');
    const res = await app.request(`/p/${auth.slug}`);
    const html = await res.text();
    expect(html).toContain('"@type":"ReserveAction"');
    expect(html).toContain(`${BASE}/book/${auth.slug}`);
  });

  it('/p/:slug/llms.txt includes a ## Booking section with the URL', async () => {
    const auth = await signupAndPublish('book-llms');
    const res = await app.request(`/p/${auth.slug}/llms.txt`);
    const txt = await res.text();
    expect(txt).toContain('## Booking');
    expect(txt).toContain(`${BASE}/book/${auth.slug}`);
  });
});
