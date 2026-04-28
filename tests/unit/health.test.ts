import { describe, expect, it } from 'vitest';
import { app } from '../../src/web/server.js';

describe('GET /health', () => {
  it('returns 200 with status ok', async () => {
    const res = await app.request('/health');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: 'ok' });
  });

  it('reports the runtime environment', async () => {
    const res = await app.request('/health');
    const body = (await res.json()) as { env: string };
    expect(['development', 'staging', 'production', 'test']).toContain(body.env);
  });
});
