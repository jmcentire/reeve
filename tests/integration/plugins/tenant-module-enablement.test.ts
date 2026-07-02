// Integration tests for per-tenant module enablement (factory plan Phase 5 /
// gap 7) against a real Postgres. Proves: withTenant CRUD, the owner-consent
// audit event written ATOMICALLY with the enablement row, fail-closed reads
// (no row / disabled ⇒ not enabled), and — the load-bearing property — RLS
// tenant isolation: a tenant can never read another tenant's enablement row.

import { afterAll, describe, expect, it } from 'vitest';
import { listEvents } from '../../../src/persistence/events.js';
import {
  disableModule,
  enableModule,
  getModuleEnablement,
  isModuleEnabled,
  listEnabledModules,
  listModuleEnablement,
} from '../../../src/persistence/tenant-module-enablement.js';
import { mustBeDefined } from '../../_helpers/assertions.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
});

const PLUGIN = 'acme.billing';

describe('tenant-module-enablement: CRUD + fail-closed reads', () => {
  it('a never-installed module is NOT enabled (fail-closed default)', async () => {
    const tenant = await createTestTenant('enable');
    expect(await isModuleEnabled(tenant.id, PLUGIN)).toBe(false);
    expect(await listEnabledModules(tenant.id)).toEqual([]);
    expect(await getModuleEnablement(tenant.id, PLUGIN)).toBeNull();
  });

  it('enableModule installs + enables, isModuleEnabled/listEnabledModules reflect it', async () => {
    const tenant = await createTestTenant('enable');
    const row = await enableModule(tenant.id, {
      pluginId: PLUGIN,
      manifestDigest: 'sha256:abc',
      actor: 'operator:owner-1',
    });
    expect(row.pluginId).toBe(PLUGIN);
    expect(row.enabled).toBe(true);
    expect(row.manifestDigest).toBe('sha256:abc');
    expect(await isModuleEnabled(tenant.id, PLUGIN)).toBe(true);
    expect(await listEnabledModules(tenant.id)).toEqual([PLUGIN]);
  });

  it('disableModule flips enabled=false; the row remains but is NOT enabled', async () => {
    const tenant = await createTestTenant('enable');
    await enableModule(tenant.id, { pluginId: PLUGIN, actor: 'operator:owner-1' });
    await disableModule(tenant.id, { pluginId: PLUGIN, actor: 'operator:owner-1' });
    expect(await isModuleEnabled(tenant.id, PLUGIN)).toBe(false);
    expect(await listEnabledModules(tenant.id)).toEqual([]);
    const row = mustBeDefined(await getModuleEnablement(tenant.id, PLUGIN), 'enablement row');
    expect(row.enabled).toBe(false); // audit history preserved
  });

  it('re-enabling is idempotent on the (tenant, plugin) key (one row, refreshed)', async () => {
    const tenant = await createTestTenant('enable');
    await enableModule(tenant.id, { pluginId: PLUGIN, actor: 'a' });
    await disableModule(tenant.id, { pluginId: PLUGIN, actor: 'a' });
    await enableModule(tenant.id, { pluginId: PLUGIN, manifestDigest: 'sha256:v2', actor: 'a' });
    const rows = await listModuleEnablement(tenant.id);
    expect(rows).toHaveLength(1);
    expect(mustBeDefined(rows[0], 'row').enabled).toBe(true);
    expect(mustBeDefined(rows[0], 'row').manifestDigest).toBe('sha256:v2');
  });
});

describe('tenant-module-enablement: owner-consent audit is atomic', () => {
  it('enableModule emits a tenant_module_enabled event and links it via consent_event_id', async () => {
    const tenant = await createTestTenant('consent');
    const row = await enableModule(tenant.id, {
      pluginId: PLUGIN,
      manifestDigest: 'sha256:digest',
      actor: 'operator:owner-9',
    });
    const events = await listEvents(tenant.id, { eventType: 'tenant_module_enabled' });
    expect(events).toHaveLength(1);
    const evt = mustBeDefined(events[0], 'consent event');
    expect(evt.actor).toBe('operator:owner-9');
    expect(evt.payload.plugin_id).toBe(PLUGIN);
    expect(evt.payload.manifest_digest).toBe('sha256:digest');
    // The row records WHICH event carried the consent — the fact and its audit
    // evidence are inseparable (single authoritative owner, atomic).
    expect(row.consentEventId).toBe(evt.id);
  });

  it('disableModule emits a distinct tenant_module_disabled event', async () => {
    const tenant = await createTestTenant('consent');
    await enableModule(tenant.id, { pluginId: PLUGIN, actor: 'operator:owner-9' });
    await disableModule(tenant.id, { pluginId: PLUGIN, actor: 'operator:owner-9' });
    const disabled = await listEvents(tenant.id, { eventType: 'tenant_module_disabled' });
    expect(disabled).toHaveLength(1);
    expect(mustBeDefined(disabled[0], 'disable event').payload.plugin_id).toBe(PLUGIN);
  });
});

describe('tenant-module-enablement: RLS cross-tenant isolation', () => {
  it('tenant B cannot read tenant A enablement rows (RLS); same plugin id stays separate', async () => {
    const tenantA = await createTestTenant('rls-a');
    const tenantB = await createTestTenant('rls-b');

    // Enable the SAME plugin id for both tenants — a strong test that each
    // sees ONLY its own row.
    const rowA = await enableModule(tenantA.id, { pluginId: PLUGIN, actor: 'a' });
    const rowB = await enableModule(tenantB.id, { pluginId: PLUGIN, actor: 'b' });
    expect(rowA.id).not.toBe(rowB.id);

    const seenByA = await listModuleEnablement(tenantA.id);
    const seenByB = await listModuleEnablement(tenantB.id);
    expect(seenByA).toHaveLength(1);
    expect(seenByB).toHaveLength(1);
    expect(mustBeDefined(seenByA[0], 'A row').id).toBe(rowA.id);
    expect(mustBeDefined(seenByB[0], 'B row').id).toBe(rowB.id);

    // Enable a DIFFERENT plugin only for A; B must not see it at all.
    await enableModule(tenantA.id, { pluginId: 'acme.a_only', actor: 'a' });
    expect(await isModuleEnabled(tenantB.id, 'acme.a_only')).toBe(false);
    expect(await listEnabledModules(tenantB.id)).toEqual([PLUGIN]);
    expect(await listEnabledModules(tenantA.id)).toEqual(['acme.a_only', PLUGIN]);
  });
});
