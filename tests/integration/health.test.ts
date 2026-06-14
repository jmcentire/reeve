// Readiness-probe integration tests. Real Postgres for the happy
// path; vi.spyOn swaps the auth pool for a throwing stub to
// exercise the 503 path without crashing the rest of the suite.

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import * as authPoolModule from '../../src/persistence/auth-pool.js';
import { closeAuthPool } from '../../src/persistence/auth-pool.js';
import { app } from '../../src/web/server.js';
import { closeAllPools, registerTestHooks } from './_helpers/db-test-fixtures.js';

registerTestHooks();

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

describe('GET /health/ready', () => {
  it('returns 200 ok with db: ok when Postgres is reachable', async () => {
    const res = await app.request('/health/ready');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; checks: { db: string } };
    expect(body.status).toBe('ok');
    expect(body.checks.db).toBe('ok');
  });

  it('returns 503 with db: unreachable when the DB query throws', async () => {
    // Replace getAuthPool with a stub whose .query rejects. The probe
    // catches and returns 503; the rest of the suite is unaffected
    // because afterEach restores the spy.
    const fakePool = {
      query: () => Promise.reject(new Error('simulated db outage')),
    } as unknown as ReturnType<typeof authPoolModule.getAuthPool>;
    vi.spyOn(authPoolModule, 'getAuthPool').mockReturnValue(fakePool);

    const res = await app.request('/health/ready');
    expect(res.status).toBe(503);
    const body = (await res.json()) as { status: string; checks: { db: string } };
    expect(body.status).toBe('degraded');
    expect(body.checks.db).toBe('unreachable');
  });

  it('returns 503 when the DB ping exceeds the timeout budget', async () => {
    // A pool whose query never resolves. The probe's hard timeout
    // (1.5s) should trigger and route the response to 503.
    const fakePool = {
      query: () => new Promise(() => {}),
    } as unknown as ReturnType<typeof authPoolModule.getAuthPool>;
    vi.spyOn(authPoolModule, 'getAuthPool').mockReturnValue(fakePool);

    const res = await app.request('/health/ready');
    expect(res.status).toBe(503);
    const body = (await res.json()) as { status: string; checks: { db: string } };
    expect(body.checks.db).toBe('unreachable');
  }, 5000);
});

describe('HEAD /health/ready', () => {
  it('returns 503 when the DB query throws', async () => {
    const fakePool = {
      query: () => Promise.reject(new Error('simulated db outage')),
    } as unknown as ReturnType<typeof authPoolModule.getAuthPool>;
    vi.spyOn(authPoolModule, 'getAuthPool').mockReturnValue(fakePool);

    const res = await app.request('/health/ready', { method: 'HEAD' });
    expect(res.status).toBe(503);
  });
});

describe('GET /health (alias)', () => {
  it('mirrors /health/ready when DB is healthy', async () => {
    const res = await app.request('/health');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; checks: { db: string } };
    expect(body.status).toBe('ok');
    expect(body.checks.db).toBe('ok');
  });
});
