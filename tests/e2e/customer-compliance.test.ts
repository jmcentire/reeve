// End-to-end customer compliance gateway. Drives the production Hono
// app with a MemoryObjectStorage; exercises the profile page, the
// JSON export endpoint, and the delete endpoint.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryEmailSender } from '../../src/adapters/email/memory.js';
import { closeAuthPool } from '../../src/persistence/auth-pool.js';
import { findOrCreateCustomerByPhone } from '../../src/persistence/customer-phones.js';
import { withTenant } from '../../src/persistence/tenant-context.js';
import { MemoryObjectStorage } from '../../src/storage/r2.js';
import { createAuthFlows } from '../../src/web/auth/flows.js';
import { buildApp } from '../../src/web/server.js';
import { mustBeDefined } from '../_helpers/assertions.js';
import { closeAllPools } from '../integration/_helpers/db-test-fixtures.js';

const BASE = 'http://localhost:8080';

let emailSender: MemoryEmailSender;
let storage: MemoryObjectStorage;
let app: ReturnType<typeof buildApp>;

beforeAll(() => {
  emailSender = new MemoryEmailSender();
  storage = new MemoryObjectStorage();
  const flows = createAuthFlows({ emailSender, baseUrl: BASE });
  app = buildApp({
    emailSender,
    authFlows: flows,
    baseUrl: BASE,
    secureCookies: false,
    storage,
  });
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

const uniqueEmail = (label = 'cc') =>
  `${label.toLowerCase()}-${Math.random().toString(36).slice(2, 10)}@example.invalid`;

async function signUpAndAuthenticate(label: string): Promise<{ cookie: string }> {
  const email = uniqueEmail(label);
  const signupRes = await app.request('/signup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      email,
      business_name: `${label} Co`,
      display_name: `${label} Operator`,
    }),
  });
  const got = emailSender.findLastTo(email);
  if (!got) {
    throw new Error(
      `signup ${signupRes.status} did not produce a magic-link email for ${email}; recent: ${emailSender.sent
        .slice(-5)
        .map((m) => m.to)
        .join(', ')}`,
    );
  }
  const sent = got;
  const tokenMatch = sent.text.match(/token=([A-Za-z0-9_-]+)/);
  const token = mustBeDefined(tokenMatch?.[1], 'token in email');
  const verifyRes = await app.request(`/auth/verify?token=${encodeURIComponent(token)}`);
  const setCookie = mustBeDefined(verifyRes.headers.get('Set-Cookie'), 'Set-Cookie');
  const m = setCookie.match(/^([^=]+)=([^;]+)/);
  const cookieName = mustBeDefined(m?.[1]);
  const cookieValue = mustBeDefined(m?.[2]);
  return { cookie: `${cookieName}=${cookieValue}` };
}

async function tenantFromCookie(cookie: string): Promise<string> {
  const { getAuthPool } = await import('../../src/persistence/auth-pool.js');
  const { hashToken } = await import('../../src/web/auth/tokens.js');
  const pool = getAuthPool();
  const value = cookie.split('=')[1] ?? '';
  const hash = hashToken(value);
  const result = await pool.query<{ tenant_id: string }>(
    'SELECT tenant_id FROM operator_sessions WHERE token_hash = $1 AND revoked_at IS NULL',
    [hash],
  );
  return mustBeDefined(result.rows[0]?.tenant_id, 'session tenant');
}

describe('compliance gateway end-to-end', () => {
  it('GET /operator/customers/:id renders a profile page with delete + export buttons', async () => {
    const op = await signUpAndAuthenticate('profile');
    const tenantId = await tenantFromCookie(op.cookie);
    const cust = await findOrCreateCustomerByPhone(
      tenantId as never,
      '+15555550199',
      'Bob Profile',
    );

    const res = await app.request(`/operator/customers/${cust.customerId}`, {
      headers: { Cookie: op.cookie },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Bob Profile');
    expect(html).toContain('Compliance gateway');
    expect(html).toContain(`/operator/customers/${cust.customerId}/export`);
    expect(html).toContain(`/operator/customers/${cust.customerId}/delete`);
  });

  it('GET /operator/customers/:id/export returns a JSON dump with the customer data', async () => {
    const op = await signUpAndAuthenticate('export');
    const tenantId = await tenantFromCookie(op.cookie);
    const cust = await findOrCreateCustomerByPhone(tenantId as never, '+15555550199', 'Bob Export');

    const res = await app.request(`/operator/customers/${cust.customerId}/export`, {
      headers: { Cookie: op.cookie },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toMatch(
      new RegExp(`customer-${cust.customerId}\\.json`),
    );
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.canonicalCustomerId).toBe(cust.customerId);
    expect(json.customers as unknown[]).toHaveLength(1);
  });

  it('POST /operator/customers/:id/delete removes data and confirms', async () => {
    const op = await signUpAndAuthenticate('delete');
    const tenantId = await tenantFromCookie(op.cookie);
    const cust = await findOrCreateCustomerByPhone(tenantId as never, '+15555550199', 'Bob Delete');

    const res = await app.request(`/operator/customers/${cust.customerId}/delete`, {
      method: 'POST',
      headers: { Cookie: op.cookie },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toMatch(/Deleted 1 customer/);

    // Customer is gone.
    const remaining = await withTenant(tenantId as never, async (client) =>
      client.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM customers WHERE id = $1',
        [cust.customerId],
      ),
    );
    expect(Number(remaining.rows[0]?.count ?? '0')).toBe(0);
  });

  it('GET /operator/customers/:id returns 404 for an unknown id', async () => {
    const op = await signUpAndAuthenticate('notfound');
    const res = await app.request('/operator/customers/00000000-0000-0000-0000-000000000000', {
      headers: { Cookie: op.cookie },
    });
    expect(res.status).toBe(404);
  });

  it('GET /operator/customers/:id/export returns 404 for an unknown id', async () => {
    const op = await signUpAndAuthenticate('export404');
    const res = await app.request(
      '/operator/customers/00000000-0000-0000-0000-000000000000/export',
      { headers: { Cookie: op.cookie } },
    );
    expect(res.status).toBe(404);
  });

  it('isolates customers across tenants: tenant A cannot reach tenant B customer', async () => {
    const opA = await signUpAndAuthenticate('xtA');
    const opB = await signUpAndAuthenticate('xtB');
    const tenantBId = await tenantFromCookie(opB.cookie);
    const cust = await findOrCreateCustomerByPhone(tenantBId as never, '+15555550199', 'Bob B');

    // A queries B's customer id — should 404 (RLS isolation).
    const res = await app.request(`/operator/customers/${cust.customerId}`, {
      headers: { Cookie: opA.cookie },
    });
    expect(res.status).toBe(404);
  });
});
