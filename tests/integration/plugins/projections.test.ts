// Plugin projection API end-to-end. Loads a temp-dir manifest
// declaring an allowlist of projections, then exercises:
//   - allowed reads succeed and emit plugin.read_projection
//   - reads of projections NOT in the allowlist throw
//     ProjectionDeniedError and emit plugin.read_denied
//   - reads of unknown projections throw ProjectionDeniedError
//   - reads where the plugin's tier is below the projection's
//     minimumTier throw ProjectionDeniedError
//   - reads against an unloaded plugin id throw

import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { listEvents } from '../../../src/persistence/events.js';
import { __test_clearLoadedPlugins, loadPlugin } from '../../../src/plugins/loader.js';
import { ProjectionDeniedError, readProjection } from '../../../src/plugins/projections/api.js';
import { registerProjection } from '../../../src/plugins/projections/registry.js';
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

// Each test gets a fresh loaded-plugins set so manifest declarations
// don't leak between tests. The projection registry is NOT cleared
// — first-party projections (customers.list, messages.metadata,
// events.tenant_summary) registered at setup-env bootstrap stay
// available; test-only projections use unique names so collisions
// can't happen.
beforeEach(() => {
  __test_clearLoadedPlugins();
});

// Counter so each test that calls registerProjection uses a unique
// name — the projection registry is process-wide and we don't clear
// it between tests. Tests that need a specific projection registered
// can call uniqueProjectionName() to avoid collisions.
let projCounter = 0;
const uniqueProjectionName = () => `test.proj_${++projCounter}`;

async function writeManifest(manifest: Record<string, unknown>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'reeve-proj-test-'));
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return dir;
}

// Each test that loads a plugin uses a unique id so the loader's
// duplicate-id guard doesn't trip across tests in the same worker.
let pluginCounter = 0;
const uniquePluginId = () => `reeve.proj_test_${++pluginCounter}`;

const baseManifest = (overrides: Record<string, unknown> = {}) => ({
  id: uniquePluginId(),
  name: 'Projection Test Plugin',
  description: 'Test plugin for projection gating.',
  version: '1.0.0',
  tier: 'T0',
  author: { name: 'Reeve' },
  contributions: { projections: [] },
  egress: [],
  ...overrides,
});

describe('readProjection — allowed reads', () => {
  it('returns the projection result on a successful read', async () => {
    const tenant = await createTestTenant();
    const projName = uniqueProjectionName();
    registerProjection({
      name: projName,
      description: 'A T0 projection',
      minimumTier: 'T0',
      fn: async () => ({ ok: true, count: 42 }),
    });
    const manifest = baseManifest({ contributions: { projections: [projName] } });
    const dir = await writeManifest(manifest);
    await loadPlugin(dir);

    const result = await readProjection({
      pluginId: manifest.id,
      tenantId: tenant.id,
      name: projName,
      projArgs: {},
    });
    expect(result).toEqual({ ok: true, count: 42 });

    const events = await listEvents(tenant.id, { eventType: 'plugin.read_projection' });
    expect(events).toHaveLength(1);
    expect(events[0]?.actor).toBe(`plugin:${manifest.id}`);
    expect(events[0]?.payload.projection).toBe(projName);
  });
});

describe('readProjection — denied paths', () => {
  it('throws when the projection is not in the manifest allowlist', async () => {
    const tenant = await createTestTenant();
    const allowed = uniqueProjectionName();
    const elsewhere = uniqueProjectionName();
    registerProjection({
      name: elsewhere,
      description: 'projection NOT declared in manifest',
      minimumTier: 'T0',
      fn: async () => 'should not return',
    });
    const manifest = baseManifest({ contributions: { projections: [allowed] } });
    const dir = await writeManifest(manifest);
    await loadPlugin(dir);

    await expect(
      readProjection({
        pluginId: manifest.id,
        tenantId: tenant.id,
        name: elsewhere,
        projArgs: {},
      }),
    ).rejects.toBeInstanceOf(ProjectionDeniedError);

    const events = await listEvents(tenant.id, { eventType: 'plugin.read_denied' });
    expect(events).toHaveLength(1);
    expect(events[0]?.payload.reason).toMatch(/not in manifest allowlist/);
  });

  it('throws when the projection is unknown to the registry', async () => {
    const tenant = await createTestTenant();
    const unknownName = uniqueProjectionName();
    const manifest = baseManifest({ contributions: { projections: [unknownName] } });
    const dir = await writeManifest(manifest);
    await loadPlugin(dir);

    await expect(
      readProjection({
        pluginId: manifest.id,
        tenantId: tenant.id,
        name: unknownName,
        projArgs: {},
      }),
    ).rejects.toThrow(/no projection registered/);

    const events = await listEvents(tenant.id, { eventType: 'plugin.read_denied' });
    expect(events).toHaveLength(1);
    expect(events[0]?.payload.reason).toMatch(/unknown projection/);
  });

  it('throws when the plugin tier is below the projection minimum tier', async () => {
    const tenant = await createTestTenant();
    const projName = uniqueProjectionName();
    registerProjection({
      name: projName,
      description: 'A T1 projection requiring elevated tier',
      minimumTier: 'T1',
      fn: async () => 'sensitive',
    });
    // T0 plugin trying to read a T1 projection.
    const manifest = baseManifest({
      tier: 'T0',
      contributions: { projections: [projName] },
    });
    const dir = await writeManifest(manifest);
    await loadPlugin(dir);

    await expect(
      readProjection({
        pluginId: manifest.id,
        tenantId: tenant.id,
        name: projName,
        projArgs: {},
      }),
    ).rejects.toThrow(/requires T1; plugin is T0/);
  });

  it('throws when the plugin id is not loaded', async () => {
    const tenant = await createTestTenant();
    await expect(
      readProjection({
        pluginId: 'reeve.never_loaded',
        tenantId: tenant.id,
        name: 'customers.list',
        projArgs: {},
      }),
    ).rejects.toThrow(/not loaded/);
  });
});

describe('readProjection — first-party projections', () => {
  it('customers.list returns the tenant customers', async () => {
    const tenant = await createTestTenant();
    const { findOrCreateCustomerByEmail } = await import(
      '../../../src/persistence/customer-emails.js'
    );
    await findOrCreateCustomerByEmail(tenant.id, 'a@cust.example');
    await findOrCreateCustomerByEmail(tenant.id, 'b@cust.example');

    const manifest = baseManifest({
      contributions: { projections: ['customers.list'] },
    });
    const dir = await writeManifest(manifest);
    await loadPlugin(dir);

    const result = await readProjection({
      pluginId: manifest.id,
      tenantId: tenant.id,
      name: 'customers.list',
      projArgs: { limit: 10 },
    });
    expect(Array.isArray(result)).toBe(true);
    expect((result as unknown[]).length).toBe(2);
  });

  it('events.tenant_summary aggregates event counts', async () => {
    const tenant = await createTestTenant();
    const { appendEvent } = await import('../../../src/persistence/events.js');
    await appendEvent(tenant.id, { eventType: 'test.foo', actor: 'system' });
    await appendEvent(tenant.id, { eventType: 'test.foo', actor: 'system' });
    await appendEvent(tenant.id, { eventType: 'test.bar', actor: 'system' });

    const manifest = baseManifest({
      contributions: { projections: ['events.tenant_summary'] },
    });
    const dir = await writeManifest(manifest);
    await loadPlugin(dir);

    const result = (await readProjection({
      pluginId: manifest.id,
      tenantId: tenant.id,
      name: 'events.tenant_summary',
      projArgs: {},
    })) as { eventType: string; count: number }[];

    const fooCount = result.find((r) => r.eventType === 'test.foo')?.count ?? 0;
    const barCount = result.find((r) => r.eventType === 'test.bar')?.count ?? 0;
    expect(fooCount).toBe(2);
    expect(barCount).toBe(1);
  });
});
