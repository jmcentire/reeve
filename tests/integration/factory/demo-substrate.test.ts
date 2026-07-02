// Integration tests for the software-factory DEMO substrate (plan 06, Phase 3 —
// shared-demo-tenant path) against a real Postgres. Proves the load-bearing
// properties:
//   - provisionDemo is IDEMPOTENT (re-fire → the SAME demo, no second tenant);
//   - ISOLATION: the enabled module applies ONLY to the demo tenant, the demo
//     tenant cannot read another tenant's data, and factory_demos is RLS-scoped
//     to the owner;
//   - the signed link resolves to the demo tenant, is REJECTED after expiry, and
//     only token_hash is stored;
//   - the reaper tears down an expired demo and leaves a live one alone.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashDemoToken, verifyDemoToken } from '../../../src/factory/demo/link.js';
import { provisionDemo, registerProvisionDemoOpKind } from '../../../src/factory/demo/provision.js';
import { reapExpiredDemos } from '../../../src/factory/demo/teardown.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { getDemo, listDemos } from '../../../src/persistence/factory-demos.js';
import { createSubmission, listSubmissions } from '../../../src/persistence/factory-submissions.js';
import { isModuleEnabled } from '../../../src/persistence/tenant-module-enablement.js';
import { getTenantById } from '../../../src/persistence/tenants.js';
import { mustBeDefined } from '../../_helpers/assertions.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
  trackTenantForCleanup,
  withPrivilegedClient,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

beforeAll(() => {
  // Defensive: ensure the demo-provision op is registered even if another test
  // file cleared the shared operation registry (vitest isolate=false).
  registerProvisionDemoOpKind();
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool(); // the reaper lists all tenants via the auth pool
});

const PLUGIN = 'acme.demo_feature';

async function makeSubmission(ownerId: Parameters<typeof createSubmission>[0]): Promise<string> {
  const submission = await createSubmission(ownerId, {
    kind: 'feature_request',
    title: 'demo feature',
  });
  return submission.id;
}

describe('factory demo substrate: idempotency', () => {
  it('re-firing provisionDemo returns the SAME demo and never mints a second tenant', async () => {
    const owner = await createTestTenant('demo-owner');
    const submissionId = await makeSubmission(owner.id);

    const first = await provisionDemo({ submissionId, pluginId: PLUGIN, ownerTenantId: owner.id });
    const demoTenantRef = mustBeDefined(first.demo.demoTenantRef, 'demo tenant ref');
    trackTenantForCleanup(demoTenantRef);
    // A fresh provision returns the one-time link; the demo is active.
    const link = mustBeDefined(first.link, 'fresh link');
    expect(link.fullUrl).toContain(link.token);
    expect(first.demo.status).toBe('active');

    const second = await provisionDemo({ submissionId, pluginId: PLUGIN, ownerTenantId: owner.id });
    // SAME demo + SAME demo tenant; a re-fire yields no fresh link (hash-only).
    expect(second.demo.id).toBe(first.demo.id);
    expect(second.demo.demoTenantRef).toBe(demoTenantRef);
    expect(second.link).toBeNull();

    // Exactly one demo row for the owner.
    expect(await listDemos(owner.id)).toHaveLength(1);
  });
});

describe('factory demo substrate: isolation (the crux)', () => {
  it('the module applies only to the demo tenant; data + factory_demos are RLS-isolated', async () => {
    const owner = await createTestTenant('demo-owner');
    const otherOwner = await createTestTenant('other-owner');
    const submissionId = await makeSubmission(owner.id);

    const { demo } = await provisionDemo({
      submissionId,
      pluginId: PLUGIN,
      ownerTenantId: owner.id,
    });
    const demoTenantRef = mustBeDefined(demo.demoTenantRef, 'demo tenant ref');
    trackTenantForCleanup(demoTenantRef);

    // gap-7: the module is enabled for the DEMO tenant ONLY.
    expect(await isModuleEnabled(demoTenantRef, PLUGIN)).toBe(true);
    expect(await isModuleEnabled(owner.id, PLUGIN)).toBe(false);
    expect(await isModuleEnabled(otherOwner.id, PLUGIN)).toBe(false);

    // factory_demos RLS: the owner sees its demo; another owner and the demo
    // tenant itself see NONE of it.
    expect(await listDemos(owner.id)).toHaveLength(1);
    expect(await listDemos(otherOwner.id)).toHaveLength(0);
    expect(await listDemos(demoTenantRef)).toHaveLength(0);

    // Cross-tenant data isolation: another tenant's submission is invisible to
    // the demo tenant, and the demo tenant's seeded data does not leak out.
    await createSubmission(otherOwner.id, { kind: 'bug', title: 'other-owner only' });
    expect(await listSubmissions(demoTenantRef)).toHaveLength(0);
    expect(await listSubmissions(otherOwner.id)).toHaveLength(1);
  });
});

describe('factory demo substrate: signed link', () => {
  it('resolves to the demo tenant, rejects after expiry, and stores token_hash only', async () => {
    const owner = await createTestTenant('demo-owner');
    const submissionId = await makeSubmission(owner.id);

    const { demo, link } = await provisionDemo({
      submissionId,
      pluginId: PLUGIN,
      ownerTenantId: owner.id,
    });
    const demoTenantRef = mustBeDefined(demo.demoTenantRef, 'demo tenant ref');
    trackTenantForCleanup(demoTenantRef);
    const minted = mustBeDefined(link, 'fresh link');

    // Resolves to the demo tenant.
    const resolved = await verifyDemoToken({ ownerTenantId: owner.id, token: minted.token });
    expect(mustBeDefined(resolved, 'resolved link').demoTenantRef).toBe(demoTenantRef);

    // A forged token resolves to nothing.
    expect(await verifyDemoToken({ ownerTenantId: owner.id, token: 'forged-token' })).toBeNull();

    // Rejected after expiry (window-relative clock; no literal timestamp).
    const afterExpiry = new Date(minted.expiresAt.getTime() + 60_000);
    expect(
      await verifyDemoToken({ ownerTenantId: owner.id, token: minted.token, now: afterExpiry }),
    ).toBeNull();

    // Only the HASH is stored; the persisted url carries no raw token.
    await withPrivilegedClient(async (client) => {
      const r = await client.query<{ token_hash: Buffer; url: string | null }>(
        'SELECT token_hash, url FROM factory_demos WHERE id = $1',
        [demo.id],
      );
      const row = mustBeDefined(r.rows[0], 'demo row');
      expect(row.token_hash.equals(hashDemoToken(minted.token))).toBe(true);
      expect(row.url ?? '').not.toContain(minted.token);
    });
  });
});

describe('factory demo substrate: TTL reaper', () => {
  it('tears down an expired demo (module disabled, tenant archived) and leaves a live one alone', async () => {
    const owner = await createTestTenant('demo-owner');
    const liveSubmission = await makeSubmission(owner.id);
    const expiredSubmission = await makeSubmission(owner.id);

    const live = await provisionDemo({
      submissionId: liveSubmission,
      pluginId: PLUGIN,
      ownerTenantId: owner.id,
    });
    const liveDemoTenant = mustBeDefined(live.demo.demoTenantRef, 'live demo tenant');
    trackTenantForCleanup(liveDemoTenant);

    // A demo with a tiny TTL — already expired relative to the sweep clock below.
    const expired = await provisionDemo({
      submissionId: expiredSubmission,
      pluginId: PLUGIN,
      ownerTenantId: owner.id,
      ttlMs: 1_000,
    });
    const expiredDemoTenant = mustBeDefined(expired.demo.demoTenantRef, 'expired demo tenant');
    trackTenantForCleanup(expiredDemoTenant);
    const expiredLink = mustBeDefined(expired.link, 'expired link');

    // Sweep just past the expired demo's TTL (well before the live demo's).
    const reapNow = new Date(expiredLink.expiresAt.getTime() + 60_000);
    const report = await reapExpiredDemos(reapNow);
    expect(report.tornDown).toBeGreaterThanOrEqual(1);

    // Expired demo: row torn_down, demo tenant archived, module disabled.
    const expiredAfter = mustBeDefined(await getDemo(owner.id, expired.demo.id), 'expired demo');
    expect(expiredAfter.status).toBe('torn_down');
    const expiredTenant = mustBeDefined(
      await getTenantById(expiredDemoTenant),
      'expired demo tenant row',
    );
    expect(expiredTenant.status).toBe('archived');
    expect(await isModuleEnabled(expiredDemoTenant, PLUGIN)).toBe(false);

    // Live demo: untouched.
    const liveAfter = mustBeDefined(await getDemo(owner.id, live.demo.id), 'live demo');
    expect(liveAfter.status).toBe('active');
    const liveTenant = mustBeDefined(await getTenantById(liveDemoTenant), 'live demo tenant row');
    expect(liveTenant.status).toBe('active');
    expect(await isModuleEnabled(liveDemoTenant, PLUGIN)).toBe(true);
  });
});
