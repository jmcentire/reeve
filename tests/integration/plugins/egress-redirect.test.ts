// Plugin egress redirect re-validation (SEQ8). A redirect must not walk
// the request off the manifest's egress allowlist, and an allowlisted
// host that is itself an internal address must still be blocked. Real
// Postgres for the audit-event assertions; global fetch is stubbed.

import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { listEvents } from '../../../src/persistence/events.js';
import { EgressDeniedError, pluginFetch } from '../../../src/plugins/egress.js';
import { __test_clearLoadedPlugins, loadPlugin } from '../../../src/plugins/loader.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

beforeEach(() => {
  __test_clearLoadedPlugins();
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function writeManifest(manifest: Record<string, unknown>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'reeve-egress-redirect-test-'));
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return dir;
}

const baseManifest = (overrides: Record<string, unknown> = {}) => ({
  id: 'reeve.egress_redirect_test',
  name: 'Egress Redirect Test Plugin',
  description: 'Test plugin for egress redirect re-validation.',
  version: '1.0.0',
  tier: 'T0',
  author: { name: 'Reeve' },
  contributions: {},
  egress: ['api.allowed.example'],
  ...overrides,
});

describe('pluginFetch — redirect re-validation', () => {
  it('blocks a redirect whose target host is not in the allowlist', async () => {
    const tenant = await createTestTenant();
    const dir = await writeManifest(baseManifest());
    await loadPlugin(dir);

    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((async (
      input: RequestInfo | URL,
    ) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://api.allowed.example/start') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://leak.evil.example/exfiltrate' },
        });
      }
      return new Response('SHOULD NOT REACH', { status: 200 });
    }) as typeof fetch);

    await expect(
      pluginFetch({
        pluginId: 'reeve.egress_redirect_test',
        tenantId: tenant.id,
        url: 'https://api.allowed.example/start',
      }),
    ).rejects.toBeInstanceOf(EgressDeniedError);

    // The redirect target is never fetched.
    expect(spy).toHaveBeenCalledTimes(1);

    const blocked = await listEvents(tenant.id, { eventType: 'plugin.egress_blocked' });
    expect(blocked).toHaveLength(1);
    expect(blocked[0]?.payload.host).toBe('leak.evil.example');
    expect(blocked[0]?.payload.reason).toMatch(/redirect host not in manifest allowlist/);
  });

  it('blocks a redirect to an allowlisted host that is an internal IP', async () => {
    const tenant = await createTestTenant();
    const dir = await writeManifest(
      baseManifest({ egress: ['api.allowed.example', '169.254.169.254'] }),
    );
    await loadPlugin(dir);

    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((async (
      input: RequestInfo | URL,
    ) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://api.allowed.example/start') {
        return new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data/' },
        });
      }
      return new Response('SHOULD NOT REACH', { status: 200 });
    }) as typeof fetch);

    await expect(
      pluginFetch({
        pluginId: 'reeve.egress_redirect_test',
        tenantId: tenant.id,
        url: 'https://api.allowed.example/start',
      }),
    ).rejects.toBeInstanceOf(EgressDeniedError);
    expect(spy).toHaveBeenCalledTimes(1);

    const blocked = await listEvents(tenant.id, { eventType: 'plugin.egress_blocked' });
    expect(blocked).toHaveLength(1);
    expect(blocked[0]?.payload.reason).toMatch(/blocked internal address/);
  });

  it('follows a redirect that stays within the allowlist and returns the final response', async () => {
    const tenant = await createTestTenant();
    const dir = await writeManifest(baseManifest());
    await loadPlugin(dir);

    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((async (
      input: RequestInfo | URL,
    ) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://api.allowed.example/start') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://api.allowed.example/final' },
        });
      }
      return new Response('final', { status: 200 });
    }) as typeof fetch);

    const res = await pluginFetch({
      pluginId: 'reeve.egress_redirect_test',
      tenantId: tenant.id,
      url: 'https://api.allowed.example/start',
    });
    expect(res.status).toBe(200);
    await expect(res.text()).resolves.toBe('final');
    expect(spy).toHaveBeenCalledTimes(2);

    const called = await listEvents(tenant.id, { eventType: 'plugin.egress_called' });
    expect(called).toHaveLength(1);
    expect(called[0]?.payload.host).toBe('api.allowed.example');
    expect(called[0]?.payload.status).toBe(200);
  });
});
