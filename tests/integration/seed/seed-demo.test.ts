// Demo provisioning — real-Postgres integration.
//
// Exercises provisionDemoTenant (the reusable core behind the `seed:demo` CLI)
// against the real database under the serialized single-worker harness, and
// asserts the four things a demo must satisfy:
//
//   (a) the demo TENANT + OWNER OPERATOR exist (active/ready + owner role);
//   (b) the rich corpus seeded (customers present, some PENDING review-queue
//       actions so the ActionCard demo has content);
//   (c) the minted MAGIC LINK resolves to the demo operator (redeem → same
//       email → lookupOperatorByEmail → same operator id + owner role);
//   (d) idempotency — re-provisioning with the same email reuses the SAME
//       tenant + operator (no second tenant, no duplicated corpus).
//
// Cleanup: provisionDemoTenant does not auto-clean; the test tracks the created
// tenant id through the fixtures so afterEach wipes it. (The magic_links row has
// no tenant_id and is not wiped by the tenant cleanup — harmless in the test DB,
// and each run uses a unique email so rows never collide across runs.)

import { afterAll, describe, expect, it } from 'vitest';
import type { TenantId } from '../../../src/domain/types.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { redeemMagicLink } from '../../../src/persistence/magic-links.js';
import { getOperatorById, lookupOperatorByEmail } from '../../../src/persistence/operators.js';
import { getTenantById } from '../../../src/persistence/tenants.js';
import { provisionDemoTenant } from '../../../src/seed/demo-tenant.js';
import {
  closeAllPools,
  registerTestHooks,
  trackTenantForCleanup,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

const BASE_URL = 'https://demo.example.com';

// A unique email per run so the idempotency reuse-path is deterministic within
// this file but never collides with the default demo emails other runs mint.
function uniqueDemoEmail(tag: string): string {
  return `demo+seed-demo-test-${tag}-${Date.now()}@reeve.tools`;
}

describe('seed-demo provisioning (real Postgres)', () => {
  it('(a)(b)(c) creates the demo tenant + owner, seeds the corpus, mints a resolving login link', async () => {
    const email = uniqueDemoEmail('a');
    const result = await provisionDemoTenant({
      archetype: 'plumbing',
      baseUrl: BASE_URL,
      email,
      masterSeed: 'seed-demo-integration',
    });
    trackTenantForCleanup(result.tenantId);

    expect(result.reused).toBe(false);

    // (a) the demo tenant exists and is fully wired.
    const tenant = await getTenantById(result.tenantId);
    expect(tenant).not.toBeNull();
    expect(tenant?.status).toBe('active');
    expect(tenant?.provisioningState).toBe('ready');
    expect(tenant?.name).toBe('Demo — Plumbing');

    // (a) the owner operator exists, is active, and is the owner.
    const operator = await getOperatorById(result.tenantId, result.operatorId);
    expect(operator).not.toBeNull();
    expect(operator?.email).toBe(email);
    expect(operator?.role).toBe('owner');
    expect(operator?.status).toBe('active');

    // (b) the rich corpus seeded — customers present + PENDING queue depth so
    // the ActionCard review demo has content.
    expect(result.customersTotal).toBeGreaterThan(0);
    expect(result.customersRecent).toBeGreaterThan(0);
    expect(result.pendingActions).toBeGreaterThan(0);

    // (c) the login URL carries the token and points at /auth/verify; the token
    // redeems to a login link for THIS demo operator's email, and that email
    // resolves to the same operator (owner). This is the chain the deployed
    // /auth/verify route walks to sign the visitor in as the demo owner.
    expect(result.loginUrl).toContain('/auth/verify?token=');
    expect(result.loginUrl).toContain(encodeURIComponent(result.magicLinkToken));

    const redeemed = await redeemMagicLink(result.magicLinkToken);
    expect(redeemed).not.toBeNull();
    expect(redeemed?.email).toBe(email);
    expect(redeemed?.purpose).toBe('login');

    const byEmail = await lookupOperatorByEmail(email);
    expect(byEmail?.id).toBe(result.operatorId);
    expect(byEmail?.role).toBe('owner');
    expect(byEmail?.tenantId).toBe(result.tenantId);
  });

  it('(d) is idempotent by email: re-provisioning reuses the same tenant + operator', async () => {
    const email = uniqueDemoEmail('d');
    const first = await provisionDemoTenant({
      archetype: 'therapy',
      baseUrl: BASE_URL,
      email,
      masterSeed: 'seed-demo-idempotency',
    });
    trackTenantForCleanup(first.tenantId);
    expect(first.reused).toBe(false);

    const second = await provisionDemoTenant({
      archetype: 'therapy',
      baseUrl: BASE_URL,
      email,
      masterSeed: 'seed-demo-idempotency',
    });
    // Same email — reused, not a second tenant.
    expect(second.reused).toBe(true);
    expect(second.tenantId).toBe(first.tenantId);
    expect(second.operatorId).toBe(first.operatorId);

    // Corpus did not grow on reuse (nothing re-seeded).
    expect(second.customersTotal).toBe(first.customersTotal);
    expect(second.pendingActions).toBe(first.pendingActions);

    // Still exactly one owner for the tenant (no duplicate owner minted).
    const tenantId: TenantId = first.tenantId;
    const owner = await lookupOperatorByEmail(email);
    expect(owner?.tenantId).toBe(tenantId);

    // The reuse still mints a fresh, working login link for the same operator.
    expect(second.loginUrl).not.toBe(first.loginUrl);
    const redeemed = await redeemMagicLink(second.magicLinkToken);
    expect(redeemed?.email).toBe(email);
  });
});
