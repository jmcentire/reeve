// Plugin egress wrapper end-to-end. Verifies:
//   - Allowed-host fetch goes through and emits plugin.egress_called
//   - Blocked-host fetch throws EgressDeniedError + emits plugin.egress_blocked
//   - Malformed URL throws + emits with reason
//   - Unloaded plugin id throws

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
  const dir = await mkdtemp(join(tmpdir(), 'reeve-egress-test-'));
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return dir;
}

const baseManifest = (overrides: Record<string, unknown> = {}) => ({
  id: 'reeve.egress_test',
  name: 'Egress Test Plugin',
  description: 'Test plugin for egress allowlist enforcement.',
  version: '1.0.0',
  tier: 'T0',
  author: { name: 'Reeve' },
  contributions: {},
  egress: ['api.allowed.example'],
  ...overrides,
});

describe('pluginFetch — allowed hosts', () => {
  it('allows a fetch to a host in the manifest egress allowlist', async () => {
    const tenant = await createTestTenant();
    const dir = await writeManifest(baseManifest());
    await loadPlugin(dir);

    // Stub global fetch so the test doesn't touch the network.
    const fakeResponse = new Response('ok', { status: 200 });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(fakeResponse);

    const res = await pluginFetch({
      pluginId: 'reeve.egress_test',
      tenantId: tenant.id,
      url: 'https://api.allowed.example/healthz',
    });
    expect(res.status).toBe(200);

    const events = await listEvents(tenant.id, { eventType: 'plugin.egress_called' });
    expect(events).toHaveLength(1);
    expect(events[0]?.payload.host).toBe('api.allowed.example');
    expect(events[0]?.payload.status).toBe(200);
  });
});

describe('pluginFetch — denied paths', () => {
  it('rejects a fetch to a host NOT in the allowlist', async () => {
    const tenant = await createTestTenant();
    const dir = await writeManifest(baseManifest());
    await loadPlugin(dir);

    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('should not call'));

    await expect(
      pluginFetch({
        pluginId: 'reeve.egress_test',
        tenantId: tenant.id,
        url: 'https://leak.evil.example/exfiltrate',
      }),
    ).rejects.toBeInstanceOf(EgressDeniedError);

    // The wrapper short-circuits BEFORE calling fetch.
    expect(spy).not.toHaveBeenCalled();

    const events = await listEvents(tenant.id, { eventType: 'plugin.egress_blocked' });
    expect(events).toHaveLength(1);
    expect(events[0]?.payload.host).toBe('leak.evil.example');
    expect(events[0]?.payload.reason).toMatch(/host not in manifest allowlist/);
  });

  it('rejects a malformed URL', async () => {
    const tenant = await createTestTenant();
    const dir = await writeManifest(baseManifest());
    await loadPlugin(dir);

    await expect(
      pluginFetch({
        pluginId: 'reeve.egress_test',
        tenantId: tenant.id,
        url: 'not a url',
      }),
    ).rejects.toThrow(/malformed/);

    const events = await listEvents(tenant.id, { eventType: 'plugin.egress_blocked' });
    expect(events).toHaveLength(1);
    expect(events[0]?.payload.reason).toMatch(/malformed URL/);
  });

  it('rejects when the plugin id is not loaded', async () => {
    const tenant = await createTestTenant();
    await expect(
      pluginFetch({
        pluginId: 'reeve.never_loaded',
        tenantId: tenant.id,
        url: 'https://api.allowed.example/x',
      }),
    ).rejects.toThrow(/not loaded/);

    const events = await listEvents(tenant.id, { eventType: 'plugin.egress_blocked' });
    expect(events).toHaveLength(1);
    expect(events[0]?.payload.reason).toMatch(/plugin not loaded/);
  });

  it('emits plugin.egress_failed when fetch itself throws', async () => {
    const tenant = await createTestTenant();
    const dir = await writeManifest(baseManifest());
    await loadPlugin(dir);

    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

    await expect(
      pluginFetch({
        pluginId: 'reeve.egress_test',
        tenantId: tenant.id,
        url: 'https://api.allowed.example/x',
      }),
    ).rejects.toThrow(/ECONNREFUSED/);

    const events = await listEvents(tenant.id, { eventType: 'plugin.egress_failed' });
    expect(events).toHaveLength(1);
    expect(events[0]?.payload.reason).toMatch(/ECONNREFUSED/);
  });
});

describe('pluginFetch — empty egress allowlist denies everything', () => {
  it('a plugin with egress=[] cannot reach any host', async () => {
    const tenant = await createTestTenant();
    const dir = await writeManifest(baseManifest({ egress: [] }));
    await loadPlugin(dir);

    await expect(
      pluginFetch({
        pluginId: 'reeve.egress_test',
        tenantId: tenant.id,
        url: 'https://api.allowed.example/x',
      }),
    ).rejects.toBeInstanceOf(EgressDeniedError);
  });
});
