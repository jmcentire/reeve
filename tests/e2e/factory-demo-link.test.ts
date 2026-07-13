// End-to-end test of the factory demo-link redemption route (plan 06,
// Phase 3): mint a real demo (tenant + module enablement + seed + signed
// link) via provisionDemo, then drive GET /factory/demo/:tenantId through the
// real Hono app the way a clicked link would.
//
// Proves the live-proof loop closes:
//   - a freshly minted link renders the demo summary (module, seeded
//     customers, pending agent actions) with NO session and NO client JS;
//   - a tampered token is rejected;
//   - an expired link (short TTL) is rejected;
//   - a valid token cannot be redeemed against a DIFFERENT tenant's path;
//   - every failure mode returns the SAME status + byte-identical body (no
//     oracle distinguishing forged vs expired vs unknown tenant).
//
// Real Postgres via registerTestHooks. Run with only DATABASE_URL set.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TenantId } from '../../src/domain/types.js';
import { provisionDemo, registerProvisionDemoOpKind } from '../../src/factory/demo/provision.js';
import { closeAuthPool } from '../../src/persistence/auth-pool.js';
import { createSubmission } from '../../src/persistence/factory-submissions.js';
import { buildApp } from '../../src/web/server.js';
import { mustBeDefined } from '../_helpers/assertions.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
  trackTenantForCleanup,
} from '../integration/_helpers/db-test-fixtures.js';

registerTestHooks();

const BASE = 'http://localhost:8080';
const PLUGIN = 'acme.demo_feature';

let app: ReturnType<typeof buildApp>;

beforeAll(() => {
  // Defensive re-registration (vitest isolate=false — another file may have
  // cleared the shared operation registry).
  registerProvisionDemoOpKind();
  app = buildApp({ baseUrl: BASE, secureCookies: false });
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

interface ProvisionedLink {
  readonly ownerId: TenantId;
  readonly demoTenantRef: TenantId;
  readonly token: string;
  /** Path + query of the one-time clickable URL (relative to BASE). */
  readonly path: string;
}

async function provisionLinkedDemo(ttlMs?: number): Promise<ProvisionedLink> {
  const owner = await createTestTenant('demo-link-owner');
  const submission = await createSubmission(owner.id, {
    kind: 'feature_request',
    title: 'demo link e2e',
  });
  const { demo, link } = await provisionDemo({
    submissionId: submission.id,
    pluginId: PLUGIN,
    ownerTenantId: owner.id,
    baseUrl: BASE,
    ...(ttlMs !== undefined ? { ttlMs } : {}),
  });
  const demoTenantRef = mustBeDefined(demo.demoTenantRef, 'demo tenant ref');
  trackTenantForCleanup(demoTenantRef);
  const minted = mustBeDefined(link, 'fresh minted link');
  const url = new URL(minted.fullUrl);
  return {
    ownerId: owner.id,
    demoTenantRef,
    token: minted.token,
    path: `${url.pathname}${url.search}`,
  };
}

async function get(path: string): Promise<{ res: Response; html: string }> {
  const res = await app.request(path);
  return { res, html: await res.text() };
}

describe('factory demo link redemption (GET /factory/demo/:tenantId)', () => {
  it('renders the demo summary for a freshly minted link — no session, no client JS', async () => {
    const { demoTenantRef, path } = await provisionLinkedDemo();

    const { res, html } = await get(path);
    expect(res.status).toBe(200);

    // The summary shows what the token authorizes: the module under review,
    // the demo tenant, and the seeded corpus (cold-start: one customer + one
    // pending agent reply).
    expect(html).toContain('Demo access verified');
    expect(html).toContain(PLUGIN);
    expect(html).toContain(demoTenantRef);
    expect(html).toContain('Seeded customers');
    expect(html).toContain('send_sms_reply');

    // Bearer capability, not a session: redemption must NOT set any cookie.
    expect(res.headers.get('Set-Cookie')).toBeNull();

    // Server-rendered and complete without client JS: no htmx wiring, no
    // forms — this surface is read-only.
    expect(html).not.toMatch(/hx-(post|get)/);
    expect(html).not.toContain('unpkg.com/htmx');
    expect(html).not.toMatch(/method="post"/i);
  });

  it('rejects a tampered token', async () => {
    const { demoTenantRef, token, path } = await provisionLinkedDemo();

    // Flip the last character of the (base64url) token — same length, wrong hash.
    const lastChar = token.endsWith('A') ? 'B' : 'A';
    const tampered = path.replace(`token=${token}`, `token=${token.slice(0, -1)}${lastChar}`);
    expect(tampered).not.toBe(path);

    const { res, html } = await get(tampered);
    expect(res.status).toBe(404);
    // Nothing about the demo leaks through the rejection.
    expect(html).not.toContain(PLUGIN);
    expect(html).not.toContain(demoTenantRef);
    expect(html).toContain('This demo link is not available');
  });

  it('rejects an expired link (short TTL, real clock)', async () => {
    // 1 ms TTL: expired by the time the HTTP request runs. Same rejection as
    // a forged token — findActiveDemoByTokenHash requires expires_at > now.
    const { path } = await provisionLinkedDemo(1);
    const { res, html } = await get(path);
    expect(res.status).toBe(404);
    expect(html).toContain('This demo link is not available');
  });

  it('rejects a valid token presented against a different tenant path (cross-tenant binding)', async () => {
    const { ownerId, token, demoTenantRef } = await provisionLinkedDemo();

    // Same live token, but the path names the OWNER tenant instead of the
    // demo tenant the token is bound to. Must not render anything.
    const params = new URLSearchParams({ owner: ownerId, token });
    const { res, html } = await get(`/factory/demo/${ownerId}?${params.toString()}`);
    expect(res.status).toBe(404);
    expect(html).not.toContain(demoTenantRef);
    expect(html).not.toContain(PLUGIN);
  });

  it('rejects a live token scoped to the wrong owner (RLS scoping)', async () => {
    const { token, demoTenantRef } = await provisionLinkedDemo();
    const stranger = await createTestTenant('demo-link-stranger');

    const params = new URLSearchParams({ owner: stranger.id, token });
    const { res, html } = await get(`/factory/demo/${demoTenantRef}?${params.toString()}`);
    expect(res.status).toBe(404);
    expect(html).not.toContain(PLUGIN);
  });

  it('returns one indistinguishable rejection for every failure mode (no oracle)', async () => {
    const live = await provisionLinkedDemo();
    const expired = await provisionLinkedDemo(1);

    const lastChar = live.token.endsWith('A') ? 'B' : 'A';
    const failures: readonly string[] = [
      // Tampered token.
      live.path.replace(`token=${live.token}`, `token=${live.token.slice(0, -1)}${lastChar}`),
      // Expired link.
      expired.path,
      // Valid token, wrong tenant path.
      `/factory/demo/${live.ownerId}?${new URLSearchParams({
        owner: live.ownerId,
        token: live.token,
      }).toString()}`,
      // Missing params entirely.
      `/factory/demo/${live.demoTenantRef}`,
      // Malformed owner (not a uuid) — must not even reach the DB.
      `/factory/demo/${live.demoTenantRef}?owner=not-a-uuid&token=${live.token}`,
      // Unknown-but-well-formed everything.
      `/factory/demo/00000000-0000-4000-8000-000000000000?${new URLSearchParams({
        owner: '00000000-0000-4000-8000-000000000001',
        token: live.token,
      }).toString()}`,
    ];

    const bodies: string[] = [];
    for (const path of failures) {
      const { res, html } = await get(path);
      expect(res.status).toBe(404);
      bodies.push(html);
    }
    // Byte-identical bodies: the caller cannot distinguish forged vs expired
    // vs unknown tenant vs malformed request.
    const first = mustBeDefined(bodies[0], 'first rejection body');
    for (const body of bodies) {
      expect(body).toBe(first);
    }
  });
});
