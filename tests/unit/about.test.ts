import { describe, expect, it } from 'vitest';
import { app } from '../../src/web/server.js';

describe('GET /v1/about', () => {
  it('reports the Reeve component version', async () => {
    const res = await app.request('/v1/about');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      component: string;
      version: string;
      deps: Record<string, string>;
    };
    expect(body.component).toBe('reeve');
    expect(body.version).not.toBe('0.0.0');
    expect(body.deps['@stack/aegis']).toBeDefined();
  });
});
