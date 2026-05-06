// Liveness probe: synchronous, no I/O. Readiness (/health, /health/ready)
// pings the DB and lives in tests/integration/health.test.ts.

import { describe, expect, it } from 'vitest';
import { app } from '../../src/web/server.js';

describe('GET /health/live', () => {
  it('returns 200 with status ok', async () => {
    const res = await app.request('/health/live');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: 'ok' });
  });

  it('reports the runtime environment', async () => {
    const res = await app.request('/health/live');
    const body = (await res.json()) as { env: string };
    expect(['development', 'staging', 'production', 'test']).toContain(body.env);
  });

  it('reports the package version', async () => {
    const res = await app.request('/health/live');
    const body = (await res.json()) as { version: string };
    expect(typeof body.version).toBe('string');
    expect(body.version).not.toBe('0.0.0');
  });
});
