// End-to-end test of the software-factory intake wizard (plan 06, Phase 1).
//
// Drives the real Hono app the way a browser with JavaScript DISABLED would:
// a magic-link login, then plain form GET/POST requests that carry the CSRF
// token + hidden state and 303-redirect (PRG) step to step, ending at a
// submitted + evaluated submission. Asserts the flow needs no client JS.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryEmailSender } from '../../src/adapters/email/memory.js';
import { closeAuthPool } from '../../src/persistence/auth-pool.js';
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
  app = buildApp({ emailSender, authFlows: flows, baseUrl: BASE, secureCookies: false });
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

const uniqueEmail = (label = 'fac') =>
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

// The field steps in order; tech_spec is intentionally skipped (left blank).
const FIELD_STEPS: ReadonlyArray<{ readonly key: string; readonly value: string }> = [
  { key: 'title', value: 'Add SMS opt-out keyword handling' },
  {
    key: 'problem_statement',
    value: 'Customers who reply STOP still receive outbound messages today, a compliance gap.',
  },
  {
    key: 'acceptance_criteria',
    value:
      'A customer who replies STOP is suppressed within one message cycle and never contacted.',
  },
  { key: 'affected_surface', value: 'the outbound SMS shipper' },
  {
    key: 'concrete_example',
    value:
      'A customer texts STOP at nine and still receives a reminder at nine oh five, which must stop.',
  },
  {
    key: 'additive_scope',
    value:
      'Add a new suppression-list module and a shipper pre-send check, changing no core files.',
  },
];

describe('factory intake wizard (no JS)', () => {
  it('redirects unauthenticated visitors to /login', async () => {
    const res = await app.request('/operator/factory');
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/login');
  });

  it('completes the wizard end-to-end with plain POSTs and reaches comprehensive', async () => {
    const { cookie } = await signUpOwner('e2e');

    // Step 1 — choose the kind.
    const start = await getPage('/operator/factory/new', cookie);
    expect(start.status).toBe(200);
    // No-JS proof: the wizard forms are server POST forms, no HTMX / onsubmit.
    expect(start.html).toMatch(/method="post"/);
    expect(start.html).not.toMatch(/hx-(post|get)/);
    expect(start.html).not.toMatch(/onsubmit=/);

    const createRes = await postForm('/operator/factory', cookie, {
      csrf: extractCsrf(start.html),
      kind: 'feature_request',
    });
    expect(createRes.status).toBe(303);
    const firstStep = mustBeDefined(createRes.headers.get('Location'));
    const id = mustBeDefined(
      firstStep.match(/\/operator\/factory\/([^/]+)\/step\/title/)?.[1],
      'submission id in redirect',
    );

    // Each field step: GET (parse csrf, assert no-JS), then POST → 303 to next.
    for (const step of FIELD_STEPS) {
      const page = await getPage(`/operator/factory/${id}/step/${step.key}`, cookie);
      expect(page.status).toBe(200);
      expect(page.html).toMatch(/method="post"/);
      expect(page.html).not.toMatch(/hx-(post|get)/);
      const res = await postForm(`/operator/factory/${id}/step/${step.key}`, cookie, {
        csrf: extractCsrf(page.html),
        [step.key]: step.value,
      });
      expect(res.status).toBe(303);
    }

    // tech_spec step — skip it (submit blank). It must not be required.
    const techPage = await getPage(`/operator/factory/${id}/step/tech_spec`, cookie);
    expect(techPage.status).toBe(200);
    const techRes = await postForm(`/operator/factory/${id}/step/tech_spec`, cookie, {
      csrf: extractCsrf(techPage.html),
      tech_spec: '',
    });
    expect(techRes.status).toBe(303);
    expect(mustBeDefined(techRes.headers.get('Location'))).toMatch(/\/review$/);

    // Review → submit → PRG to the result.
    const review = await getPage(`/operator/factory/${id}/review`, cookie);
    expect(review.status).toBe(200);
    const submitRes = await postForm(`/operator/factory/${id}/submit`, cookie, {
      csrf: extractCsrf(review.html),
    });
    expect(submitRes.status).toBe(303);
    expect(mustBeDefined(submitRes.headers.get('Location'))).toBe(`/operator/factory/${id}`);

    // Result — the codified gate found it comprehensive.
    const result = await getPage(`/operator/factory/${id}`, cookie);
    expect(result.status).toBe(200);
    expect(result.html).toMatch(/comprehensive/i);
  });

  it('rejects a step POST with a bad CSRF token', async () => {
    const { cookie } = await signUpOwner('csrf');
    const start = await getPage('/operator/factory/new', cookie);
    const createRes = await postForm('/operator/factory', cookie, {
      csrf: extractCsrf(start.html),
      kind: 'bug',
    });
    const id = mustBeDefined(
      mustBeDefined(createRes.headers.get('Location')).match(
        /\/operator\/factory\/([^/]+)\/step\/title/,
      )?.[1],
    );
    const res = await postForm(`/operator/factory/${id}/step/title`, cookie, {
      csrf: 'not-a-valid-token',
      title: 'anything',
    });
    expect(res.status).toBe(403);
  });

  it('re-prompts (422) when a required step is left blank', async () => {
    const { cookie } = await signUpOwner('blank');
    const start = await getPage('/operator/factory/new', cookie);
    const createRes = await postForm('/operator/factory', cookie, {
      csrf: extractCsrf(start.html),
      kind: 'spec',
    });
    const id = mustBeDefined(
      mustBeDefined(createRes.headers.get('Location')).match(
        /\/operator\/factory\/([^/]+)\/step\/title/,
      )?.[1],
    );
    const page = await getPage(`/operator/factory/${id}/step/title`, cookie);
    const res = await postForm(`/operator/factory/${id}/step/title`, cookie, {
      csrf: extractCsrf(page.html),
      title: '   ',
    });
    expect(res.status).toBe(422);
  });
});
