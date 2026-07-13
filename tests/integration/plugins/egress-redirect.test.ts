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

describe('pluginFetch — resolve-then-check DNS gate', () => {
  it('blocks an allowlisted DNS NAME that resolves to a private IP', async () => {
    const tenant = await createTestTenant();
    // The host is a syntactically-fine DNS name (not an IP literal) and IS in
    // the allowlist — the literal / syntactic guard cannot see that it points
    // at a private IP. Only the resolve-then-check gate catches it.
    const dir = await writeManifest(baseManifest({ egress: ['rebind.allowed.example'] }));
    await loadPlugin(dir);

    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('SHOULD NOT REACH'));

    await expect(
      pluginFetch({
        pluginId: 'reeve.egress_redirect_test',
        tenantId: tenant.id,
        url: 'https://rebind.allowed.example/data',
        resolveHost: async () => ['10.0.0.5'],
      }),
    ).rejects.toBeInstanceOf(EgressDeniedError);

    // Blocked at the resolve gate BEFORE any socket is opened.
    expect(spy).not.toHaveBeenCalled();

    const blocked = await listEvents(tenant.id, { eventType: 'plugin.egress_blocked' });
    expect(blocked).toHaveLength(1);
    expect(blocked[0]?.payload.reason).toMatch(/resolves via DNS to a blocked internal address/);
    expect(blocked[0]?.payload.resolvedAddress).toBe('10.0.0.5');
    expect(blocked[0]?.payload.addressCategory).toBe('private');
  });

  it('blocks when ANY of several resolved addresses is internal (multi-record)', async () => {
    const tenant = await createTestTenant();
    const dir = await writeManifest(baseManifest({ egress: ['split.allowed.example'] }));
    await loadPlugin(dir);

    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('SHOULD NOT REACH'));

    await expect(
      pluginFetch({
        pluginId: 'reeve.egress_redirect_test',
        tenantId: tenant.id,
        url: 'https://split.allowed.example/data',
        // One public, one metadata address — split-horizon / rebinding shape.
        resolveHost: async () => ['93.184.216.34', '169.254.169.254'],
      }),
    ).rejects.toBeInstanceOf(EgressDeniedError);
    expect(spy).not.toHaveBeenCalled();

    const blocked = await listEvents(tenant.id, { eventType: 'plugin.egress_blocked' });
    expect(blocked).toHaveLength(1);
    expect(blocked[0]?.payload.resolvedAddress).toBe('169.254.169.254');
    expect(blocked[0]?.payload.addressCategory).toBe('link-local');
  });

  it('blocks a redirect to an allowlisted host that RESOLVES to a private IP', async () => {
    const tenant = await createTestTenant();
    const dir = await writeManifest(
      baseManifest({ egress: ['api.allowed.example', 'rebind.allowed.example'] }),
    );
    await loadPlugin(dir);

    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((async (
      input: RequestInfo | URL,
    ) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://api.allowed.example/start') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://rebind.allowed.example/x' },
        });
      }
      return new Response('SHOULD NOT REACH', { status: 200 });
    }) as typeof fetch);

    await expect(
      pluginFetch({
        pluginId: 'reeve.egress_redirect_test',
        tenantId: tenant.id,
        url: 'https://api.allowed.example/start',
        // First hop resolves public; the redirect target resolves internal.
        resolveHost: async (host) =>
          host === 'rebind.allowed.example' ? ['169.254.169.254'] : ['93.184.216.34'],
      }),
    ).rejects.toBeInstanceOf(EgressDeniedError);

    // Only the first (public) hop is fetched; the rebinding redirect target is
    // never dialed.
    expect(spy).toHaveBeenCalledTimes(1);

    const blocked = await listEvents(tenant.id, { eventType: 'plugin.egress_blocked' });
    expect(blocked).toHaveLength(1);
    expect(blocked[0]?.payload.host).toBe('rebind.allowed.example');
    expect(blocked[0]?.payload.reason).toMatch(/resolves via DNS to a blocked internal address/);
  });

  it('enforces the redirect hop limit (too many redirects)', async () => {
    const tenant = await createTestTenant();
    const dir = await writeManifest(baseManifest());
    await loadPlugin(dir);

    // Every request redirects again within the allowlist → the hop budget
    // must abort the chain rather than following forever.
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((async () => {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://api.allowed.example/next' },
      });
    }) as typeof fetch);

    await expect(
      pluginFetch({
        pluginId: 'reeve.egress_redirect_test',
        tenantId: tenant.id,
        url: 'https://api.allowed.example/start',
        resolveHost: async () => ['93.184.216.34'],
      }),
    ).rejects.toThrow(/too many redirects/);

    // MAX_EGRESS_REDIRECTS (5) hops are followed, then the 6th fetch's 302
    // trips the limit: 6 fetches total.
    expect(spy).toHaveBeenCalledTimes(6);

    const blocked = await listEvents(tenant.id, { eventType: 'plugin.egress_blocked' });
    expect(blocked).toHaveLength(1);
    expect(blocked[0]?.payload.reason).toMatch(/too many redirects/);
  });

  it('allows an allowlisted host that resolves to a PUBLIC IP', async () => {
    const tenant = await createTestTenant();
    const dir = await writeManifest(baseManifest());
    await loadPlugin(dir);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('ok', { status: 200 }));

    const res = await pluginFetch({
      pluginId: 'reeve.egress_redirect_test',
      tenantId: tenant.id,
      url: 'https://api.allowed.example/ok',
      resolveHost: async () => ['93.184.216.34'],
    });
    expect(res.status).toBe(200);

    const called = await listEvents(tenant.id, { eventType: 'plugin.egress_called' });
    expect(called).toHaveLength(1);
  });
});
