// Request-log middleware is end-to-end testable through the Hono app
// (the unit-test harness uses `app.request(...)` in-process), but the
// pure piece worth pinning down is the correlation-id contract:
// inbound x-correlation-id is preserved on the response; absence
// generates a fresh UUID.

import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { logger } from '../../src/observability/logger.js';
import { requestLogMiddleware } from '../../src/web/middleware/request-log.js';

function buildHarness(): Hono {
  const app = new Hono();
  app.use('*', requestLogMiddleware);
  app.get('/echo', (c) => c.json({ ok: true }));
  app.get('/boom', () => {
    throw new Error('intentional');
  });
  app.onError((err, c) => c.json({ error: err.message }, 500));
  return app;
}

describe('requestLogMiddleware', () => {
  it('echoes back an inbound x-correlation-id', async () => {
    const app = buildHarness();
    const res = await app.request('/echo', {
      headers: { 'x-correlation-id': 'cid-from-client' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-correlation-id')).toBe('cid-from-client');
  });

  it('generates a uuid when no correlation id is supplied', async () => {
    const app = buildHarness();
    const res = await app.request('/echo');
    const cid = res.headers.get('x-correlation-id');
    expect(cid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('still attaches a correlation id when the handler throws', async () => {
    const app = buildHarness();
    const res = await app.request('/boom');
    expect(res.status).toBe(500);
    // onError ran and produced a response; the correlation id should
    // be on it because the middleware set it before next().
    expect(res.headers.get('x-correlation-id')).toBeTruthy();
  });

  it('logs thrown handler with status=500 (finally runs before onError)', async () => {
    const app = buildHarness();
    // Capture the structured fields the middleware emits at the
    // 'request' line. finally reads c.res.status BEFORE app.onError
    // sets the 500 response, so without the override the logged
    // status would be the default 200 — which silently undercounts
    // 5xx in dashboards filtering on the status field.
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation((() => {}) as never);
    try {
      await app.request('/boom');
      const requestLine = errorSpy.mock.calls.find((call) => call[1] === 'request');
      expect(requestLine).toBeDefined();
      const fields = requestLine?.[0] as Record<string, unknown>;
      expect(fields.status).toBe(500);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('does not echo back an empty inbound id (treats it as absent)', async () => {
    const app = buildHarness();
    const res = await app.request('/echo', {
      headers: { 'x-correlation-id': '' },
    });
    const cid = res.headers.get('x-correlation-id');
    // Empty header → middleware generates fresh UUID.
    expect(cid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
  });

  it('rejects oversized inbound correlation id (replaces with fresh UUID)', async () => {
    const app = buildHarness();
    const oversized = 'a'.repeat(200);
    const res = await app.request('/echo', {
      headers: { 'x-correlation-id': oversized },
    });
    const cid = res.headers.get('x-correlation-id');
    expect(cid).not.toBe(oversized);
    expect(cid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
  });

  it('rejects inbound correlation id with unsafe characters', async () => {
    const app = buildHarness();
    // Spaces, slashes, and CRLF are not in [A-Za-z0-9._-]. The middleware
    // replaces with a fresh UUID rather than echoing the user-supplied
    // value into log lines and response headers.
    const dirty = 'evil/value with spaces';
    const res = await app.request('/echo', {
      headers: { 'x-correlation-id': dirty },
    });
    const cid = res.headers.get('x-correlation-id');
    expect(cid).not.toBe(dirty);
    expect(cid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
  });
});
