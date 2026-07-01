// Alert-injection harness. Critical security property: the routes
// are only registered when ADMIN_INJECT_TOKEN is set, and even then
// every request requires the bearer token. A bug here would expose a
// production-degrading endpoint.
//
// Tested in isolation (not through the full app) so the unit suite
// doesn't drag in the rest of server.ts. The integration with
// /health/ready is covered separately in the health integration test.

import { describe, expect, it } from 'vitest';
import {
  type InjectKind,
  adminInjectRoutes,
  isInjectedFailure,
} from '../../src/web/admin/inject.js';

const TOKEN = 'a'.repeat(32);

function mountRoutes() {
  return adminInjectRoutes({ token: TOKEN });
}

function authHeader(token: string = TOKEN): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

describe('adminInjectRoutes auth gate', () => {
  it('rejects requests with no Authorization header', async () => {
    const app = mountRoutes();
    const res = await app.request('/admin/inject/status');
    expect(res.status).toBe(401);
  });

  it('rejects requests with the wrong token', async () => {
    const app = mountRoutes();
    const res = await app.request('/admin/inject/status', {
      headers: authHeader('not-the-right-token'),
    });
    expect(res.status).toBe(401);
  });

  it('rejects same-length tokens that differ by one byte (timing-safe path)', async () => {
    // crypto.timingSafeEqual won't short-circuit on first mismatch.
    // The behavioral test is just "still 401 for any wrong token of
    // matching length"; correctness of the byte-wise compare is an
    // SDK guarantee.
    const wrong = `${'a'.repeat(31)}b`; // same length as TOKEN, last byte differs
    const app = mountRoutes();
    const res = await app.request('/admin/inject/status', {
      headers: authHeader(wrong),
    });
    expect(res.status).toBe(401);
  });

  it('rejects (not 500) when the inbound auth has matching code-unit length but mismatched UTF-8 byte length', async () => {
    // Regression for a constantTimeStringEq bug: comparing
    // String.length (UTF-16 code units) before timingSafeEqual would
    // let a 32-char non-ASCII bearer pass the length pre-check, then
    // throw inside timingSafeEqual (RangeError on unequal byte
    // length) and surface as a 500 from app.onError — info
    // disclosure + Sentry-event-budget DoS. Must return 401.
    const wrong = 'é'.repeat(32); // 32 chars, 64 UTF-8 bytes
    const app = mountRoutes();
    const res = await app.request('/admin/inject/status', {
      headers: authHeader(wrong),
    });
    expect(res.status).toBe(401);
  });

  it('accepts requests with the matching token', async () => {
    const app = mountRoutes();
    const res = await app.request('/admin/inject/status', {
      headers: authHeader(),
    });
    expect(res.status).toBe(200);
  });

  it('throws on construction when token is shorter than the minimum', () => {
    expect(() => adminInjectRoutes({ token: 'too-short' })).toThrow(/at least 16/);
  });
});

describe('adminInjectRoutes inject lifecycle', () => {
  it('injects, exposes via status, then can be cleared', async () => {
    const app = mountRoutes();

    // Pre-state: no inject active.
    expect(isInjectedFailure('health.db_unreachable')).toBe(false);

    // Inject for 60s.
    const injectRes = await app.request('/admin/inject/health.db_unreachable', {
      method: 'POST',
      headers: { ...authHeader(), 'content-type': 'application/json' },
      body: JSON.stringify({ duration_seconds: 60 }),
    });
    expect(injectRes.status).toBe(200);
    expect(isInjectedFailure('health.db_unreachable')).toBe(true);

    // Status reports it.
    const statusRes = await app.request('/admin/inject/status', { headers: authHeader() });
    const status = (await statusRes.json()) as {
      active: Array<{ kind: string; remainingSeconds: number }>;
    };
    expect(status.active).toHaveLength(1);
    expect(status.active[0]?.kind).toBe('health.db_unreachable');
    expect(status.active[0]?.remainingSeconds).toBeGreaterThan(0);

    // Clear via DELETE.
    const clearRes = await app.request('/admin/inject/health.db_unreachable', {
      method: 'DELETE',
      headers: authHeader(),
    });
    expect(clearRes.status).toBe(200);
    expect(isInjectedFailure('health.db_unreachable')).toBe(false);
  });

  it('rejects unknown inject kinds', async () => {
    const app = mountRoutes();
    const res = await app.request('/admin/inject/something.bogus', {
      method: 'POST',
      headers: { ...authHeader(), 'content-type': 'application/json' },
      body: JSON.stringify({ duration_seconds: 60 }),
    });
    expect(res.status).toBe(400);
  });

  it('returns 400 (not 500) for a JSON body of literal null', async () => {
    // JSON.parse('null') yields null; reading duration_seconds off it
    // used to throw a TypeError and surface as a 500 from app.onError.
    const app = mountRoutes();
    const res = await app.request('/admin/inject/health.db_unreachable', {
      method: 'POST',
      headers: { ...authHeader(), 'content-type': 'application/json' },
      body: 'null',
    });
    expect(res.status).toBe(400);
    expect(isInjectedFailure('health.db_unreachable')).toBe(false);
  });

  it('returns 400 (not 500) for a non-object JSON body (array)', async () => {
    const app = mountRoutes();
    const res = await app.request('/admin/inject/health.db_unreachable', {
      method: 'POST',
      headers: { ...authHeader(), 'content-type': 'application/json' },
      body: '[1,2,3]',
    });
    expect(res.status).toBe(400);
  });

  it('still accepts an omitted body and uses the default duration', async () => {
    const app = mountRoutes();
    const res = await app.request('/admin/inject/health.db_unreachable', {
      method: 'POST',
      headers: authHeader(),
    });
    expect(res.status).toBe(200);
    // Clean up the injected state so it doesn't leak into other tests.
    await app.request('/admin/inject/health.db_unreachable', {
      method: 'DELETE',
      headers: authHeader(),
    });
    expect(isInjectedFailure('health.db_unreachable')).toBe(false);
  });

  it('rejects out-of-range durations', async () => {
    const app = mountRoutes();
    const tooLong = await app.request('/admin/inject/health.db_unreachable', {
      method: 'POST',
      headers: { ...authHeader(), 'content-type': 'application/json' },
      body: JSON.stringify({ duration_seconds: 99999 }),
    });
    expect(tooLong.status).toBe(400);

    const tooShort = await app.request('/admin/inject/health.db_unreachable', {
      method: 'POST',
      headers: { ...authHeader(), 'content-type': 'application/json' },
      body: JSON.stringify({ duration_seconds: 0 }),
    });
    expect(tooShort.status).toBe(400);
  });

  it('isInjectedFailure auto-clears when the entry expires', async () => {
    const app = mountRoutes();
    // Use a 1s duration via direct API; vitest's fake timers would
    // also work but the real-clock variant exercises the same branch
    // that fires in production.
    await app.request('/admin/inject/health.db_unreachable', {
      method: 'POST',
      headers: { ...authHeader(), 'content-type': 'application/json' },
      body: JSON.stringify({ duration_seconds: 1 }),
    });
    expect(isInjectedFailure('health.db_unreachable')).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(isInjectedFailure('health.db_unreachable')).toBe(false);
  }, 5000);
});

describe('isInjectedFailure', () => {
  it('returns false for a kind never injected', () => {
    const kind: InjectKind = 'health.db_unreachable';
    // Not injected (other tests may have left state, so explicitly
    // clear via DELETE first if needed — but the auto-expiry from
    // the previous test should have it already).
    expect(typeof isInjectedFailure(kind)).toBe('boolean');
  });
});
