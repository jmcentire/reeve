// End-to-end test of the beta-interest form endpoint. Drives the
// real Hono app with a synthesized form POST.

import { afterAll, describe, expect, it } from 'vitest';
import { MemoryEmailSender } from '../../src/adapters/email/memory.js';
import { closeAuthPool, getAuthPool } from '../../src/persistence/auth-pool.js';
import { withTenant } from '../../src/persistence/tenant-context.js';
import { createTenant } from '../../src/persistence/tenants.js';
import { createAuthFlows } from '../../src/web/auth/flows.js';
import { buildApp } from '../../src/web/server.js';
import { closeAllPools } from '../integration/_helpers/db-test-fixtures.js';

const BASE = 'http://localhost:8080';

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

function buildTestApp(tenantId?: string) {
  const emailSender = new MemoryEmailSender();
  const flows = createAuthFlows({ emailSender, baseUrl: BASE });
  return buildApp({
    emailSender,
    authFlows: flows,
    baseUrl: BASE,
    secureCookies: false,
    ...(tenantId ? { betaInterestTenantId: tenantId } : {}),
  });
}

function formBody(fields: Record<string, string>): string {
  return Object.entries(fields)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
}

describe('POST /beta-interest', () => {
  it('persists the lead and redirects to the thanks page', async () => {
    const app = buildTestApp();
    const email = `lead-${Math.random().toString(36).slice(2, 10)}@example.com`;
    const res = await app.request('/beta-interest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody({
        email,
        business_name: 'Test Plumbing',
        vertical: 'residential plumbing',
        notes: 'currently using an answering service',
        source: 'reeve.tools/safety',
      }),
    });
    expect(res.status).toBe(303);
    const location = res.headers.get('Location') ?? '';
    expect(location).toMatch(/beta-interest\/thanks$/);

    const result = await getAuthPool().query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM beta_interest WHERE email = $1',
      [email],
    );
    expect(Number(result.rows[0]?.count ?? '0')).toBe(1);
  });

  it('rejects malformed email', async () => {
    const app = buildTestApp();
    const res = await app.request('/beta-interest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody({
        email: 'not-an-email',
        business_name: 'X',
      }),
    });
    expect(res.status).toBe(422);
    const body = await res.text();
    expect(body).toMatch(/Email/i);
  });

  it('rejects missing business_name', async () => {
    const app = buildTestApp();
    const res = await app.request('/beta-interest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody({ email: 'a@b.example' }),
    });
    expect(res.status).toBe(422);
  });

  it('rejects oversized notes', async () => {
    const app = buildTestApp();
    const huge = 'x'.repeat(5001);
    const res = await app.request('/beta-interest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody({
        email: 'a@b.example',
        business_name: 'X',
        notes: huge,
      }),
    });
    expect(res.status).toBe(422);
  });

  it('rejects oversized business_name (422, not 500)', async () => {
    // Just over the 200-char DB CHECK bound. Without a server-side
    // cap this reaches the INSERT and fails as a 500; the cap makes it
    // a clean 4xx. Uses a dedicated IP so it doesn't spend the shared
    // in-memory rate-limit budget the other cases rely on.
    const app = buildTestApp();
    const res = await app.request('/beta-interest', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Forwarded-For': '198.51.100.7',
      },
      body: formBody({
        email: 'a@b.example',
        business_name: 'B'.repeat(201),
      }),
    });
    expect(res.status).toBe(422);
  });

  it('rate-limits after 5 submissions from the same IP within an hour', async () => {
    const app = buildTestApp();
    const submit = () =>
      app.request('/beta-interest', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Forwarded-For': '203.0.113.42',
        },
        body: formBody({
          email: `rl-${Math.random().toString(36).slice(2, 8)}@example.com`,
          business_name: 'Rate-Limit Test',
          source: 'reeve.tools/safety',
        }),
      });
    // Five succeed.
    for (let i = 0; i < 5; i += 1) {
      const res = await submit();
      expect(res.status).toBe(303);
    }
    // Sixth is rate-limited.
    const res = await submit();
    expect(res.status).toBe(429);
  });

  it('ingests as an inbound email when the founder tenant is configured', async () => {
    const tenant = await createTenant({
      name: `beta-test-${Math.random().toString(36).slice(2, 8)}`,
      status: 'active',
      timezone: 'America/Los_Angeles',
    });
    const app = buildTestApp(tenant.id);

    const submitter = `lead-${Math.random().toString(36).slice(2, 8)}@example.com`;
    const res = await app.request('/beta-interest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody({
        email: submitter,
        business_name: 'Acme Roofing',
        vertical: 'commercial roofing',
        source: 'reeve.tools/safety',
      }),
    });
    expect(res.status).toBe(303);

    // The synthesized inbound email should be visible in the
    // founder's tenant's messages table.
    const messages = await withTenant(tenant.id, async (client) => {
      return client.query<{ subject: string; body: string }>(
        `SELECT subject, body FROM messages WHERE customer_id = (
            SELECT customer_id FROM customer_emails WHERE email = $1 LIMIT 1
          )`,
        [submitter],
      );
    });
    expect(messages.rows.length).toBe(1);
    expect(messages.rows[0]?.subject).toMatch(/Beta interest: Acme Roofing/);
    expect(messages.rows[0]?.body).toContain('commercial roofing');
  });
});
