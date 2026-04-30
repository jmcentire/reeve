// End-to-end test of the magic-link auth flow through the HTTP layer.
// Uses Hono's testClient so requests go through the real router,
// middleware, and route handlers — no mocking of the framework.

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

const uniqueEmail = (label = 'e2e') =>
  `${label}-${Math.random().toString(36).slice(2, 10)}@example.invalid`;

function extractToken(text: string): string {
  const match = text.match(/token=([A-Za-z0-9_-]+)/);
  if (!match) throw new Error(`no token in email body: ${text}`);
  return mustBeDefined(match[1], 'token capture group');
}

function extractCookie(setCookie: string): { name: string; value: string } {
  const m = setCookie.match(/^([^=]+)=([^;]+)/);
  if (!m) throw new Error(`malformed Set-Cookie: ${setCookie}`);
  return {
    name: mustBeDefined(m[1], 'cookie name'),
    value: mustBeDefined(m[2], 'cookie value'),
  };
}

describe('signup → verify → authenticated → logout end-to-end', () => {
  it('walks an operator through the full flow', async () => {
    const email = uniqueEmail('full');

    const signupForm = new URLSearchParams({
      email,
      business_name: 'E2E Plumbing',
      display_name: 'E2E Operator',
    });
    const signupRes = await app.request('/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: signupForm,
    });
    expect(signupRes.status).toBe(200);
    expect(await signupRes.text()).toMatch(/check your email/i);

    const sent = mustBeDefined(emailSender.findLastTo(email), 'magic-link email');
    const token = extractToken(sent.text);

    const verifyRes = await app.request(`/auth/verify?token=${encodeURIComponent(token)}`);
    expect(verifyRes.status).toBe(302);
    const setCookie = mustBeDefined(verifyRes.headers.get('Set-Cookie'), 'Set-Cookie header');
    const cookie = extractCookie(setCookie);
    expect(cookie.name).toBe('reeve_session');
    expect(cookie.value.length).toBeGreaterThan(40);

    const homeRes = await app.request('/', {
      headers: { Cookie: `${cookie.name}=${cookie.value}` },
    });
    expect(homeRes.status).toBe(302);
    // Fresh signup hasn't completed onboarding yet → land in onboarding.
    // (Once onboarding completes, '/' redirects to /operator/review-queue.)
    expect(homeRes.headers.get('Location')).toBe('/onboarding');

    const homeUnauthRes = await app.request('/');
    expect(homeUnauthRes.status).toBe(302);
    expect(homeUnauthRes.headers.get('Location')).toBe('/login');

    const logoutRes = await app.request('/logout', {
      method: 'POST',
      headers: { Cookie: `${cookie.name}=${cookie.value}` },
    });
    expect(logoutRes.status).toBe(302);
    expect(logoutRes.headers.get('Location')).toBe('/login');

    const homeAfterLogoutRes = await app.request('/', {
      headers: { Cookie: `${cookie.name}=${cookie.value}` },
    });
    expect(homeAfterLogoutRes.status).toBe(302);
    expect(homeAfterLogoutRes.headers.get('Location')).toBe('/login');
  });

  it('rejects an invalid verify token with a 400', async () => {
    const verifyRes = await app.request('/auth/verify?token=not-a-real-token');
    expect(verifyRes.status).toBe(400);
    expect(await verifyRes.text()).toMatch(/invalid|expired/i);
  });

  it('signup form rejects a missing business name', async () => {
    const form = new URLSearchParams({
      email: uniqueEmail('missing-business'),
      business_name: '',
      display_name: 'Test',
    });
    const res = await app.request('/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/business name is required/i);
  });

  it('login for an unknown email returns the same shape as login for a known email', async () => {
    const unknownEmail = uniqueEmail('unknown-e2e');
    const before = emailSender.sent.length;
    const res = await app.request('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ email: unknownEmail }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/check your email/i);
    expect(emailSender.findLastTo(unknownEmail)).toBeUndefined();
    expect(emailSender.sent.length).toBe(before);
  });
});
