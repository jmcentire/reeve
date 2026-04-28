// QBO importer adapter tests. fetchImpl injection so no real HTTP;
// signet vault primed with token + realmId. Tests pin down query
// construction, pagination cursor advance, and field parsing.

import { afterAll, describe, expect, it } from 'vitest';
import { QuickBooksImporter, parseQBOCustomer } from '../../../src/adapters/imports/qbo.js';
import type { OauthProvider, TokenSet } from '../../../src/adapters/oauth/interface.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { getSignet } from '../../../src/signet/stub.js';
import { mustBeDefined } from '../../_helpers/assertions.js';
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

const stubProvider: OauthProvider = {
  vendor: 'intuit',
  buildAuthUrl: () => '',
  exchangeCodeForTokens: async () => {
    throw new Error('not used');
  },
  refreshAccessToken: async (): Promise<TokenSet> => ({
    accessToken: 'refreshed',
    refreshToken: null,
    expiresAt: new Date(Date.now() + 3600 * 1000),
    scope: '',
    tokenType: 'Bearer',
    idToken: null,
    extra: {},
  }),
};

async function setupTenantWithQBOAuth() {
  const tenant = await createTestTenant();
  const signet = getSignet();
  await signet.put({
    tenantId: tenant.id,
    vendor: 'intuit',
    credentialKey: 'oauth_access_token',
    value: 'fake.qbo.access',
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });
  await signet.put({
    tenantId: tenant.id,
    vendor: 'intuit',
    credentialKey: 'realmId',
    value: '9341123456789',
  });
  return tenant;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('QuickBooksImporter.fetchCustomers', () => {
  it('parses a basic customer with email + phone + address', async () => {
    const tenant = await setupTenantWithQBOAuth();
    const fakeFetch: typeof fetch = async () =>
      jsonResponse({
        QueryResponse: {
          Customer: [
            {
              Id: '42',
              DisplayName: 'Bob Customer',
              CompanyName: "Bob's Plumbing Inc",
              PrimaryEmailAddr: { Address: 'BOB@CUST.example' },
              PrimaryPhone: { FreeFormNumber: '+1 (555) 010-2345' },
              BillAddr: {
                Line1: '123 Main St',
                City: 'Austin',
                CountrySubDivisionCode: 'TX',
                PostalCode: '78701',
                Country: 'USA',
              },
              Notes: 'fixed sink in 2024',
              Active: true,
              MetaData: { LastUpdatedTime: '2026-04-29T10:00:00-05:00' },
            },
          ],
        },
      });

    const importer = new QuickBooksImporter({
      signet: getSignet(),
      intuitOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    const result = await importer.fetchCustomers({ tenantId: tenant.id });
    expect(result.customers).toHaveLength(1);
    const c = mustBeDefined(result.customers[0]);
    expect(c.externalId).toBe('42');
    expect(c.displayName).toBe('Bob Customer');
    expect(c.companyName).toBe("Bob's Plumbing Inc");
    // Email normalized to lowercase, address parsed into structured form.
    expect(c.emailAddress).toBe('bob@cust.example');
    expect(c.phoneNumber).toBe('+1 (555) 010-2345');
    expect(c.billingAddress).toMatchObject({
      line1: '123 Main St',
      city: 'Austin',
      stateRegion: 'TX',
      postalCode: '78701',
    });
    expect(c.notes).toBe('fixed sink in 2024');
    expect(c.active).toBe(true);
    expect(c.metaUpdatedAt?.toISOString()).toBe('2026-04-29T15:00:00.000Z');
  });

  it('handles missing optional fields gracefully', async () => {
    const tenant = await setupTenantWithQBOAuth();
    const fakeFetch: typeof fetch = async () =>
      jsonResponse({
        QueryResponse: {
          Customer: [{ Id: '99', DisplayName: 'No-Email Customer' }],
        },
      });
    const importer = new QuickBooksImporter({
      signet: getSignet(),
      intuitOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    const result = await importer.fetchCustomers({ tenantId: tenant.id });
    const c = mustBeDefined(result.customers[0]);
    expect(c.emailAddress).toBeNull();
    expect(c.phoneNumber).toBeNull();
    expect(c.billingAddress).toBeNull();
    expect(c.active).toBe(true); // QBO default when Active is missing
  });

  it('passes the right query and minorversion to the QBO API', async () => {
    const tenant = await setupTenantWithQBOAuth();
    let capturedUrl: string | undefined;
    let capturedAuth: string | undefined;
    const fakeFetch: typeof fetch = async (input, init) => {
      capturedUrl = typeof input === 'string' ? input : (input as URL).toString();
      capturedAuth = new Headers(init?.headers as HeadersInit).get('Authorization') ?? undefined;
      return jsonResponse({ QueryResponse: {} });
    };
    const importer = new QuickBooksImporter({
      signet: getSignet(),
      intuitOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    await importer.fetchCustomers({ tenantId: tenant.id, pageSize: 50 });
    const url = new URL(mustBeDefined(capturedUrl));
    expect(url.pathname).toContain('/v3/company/9341123456789/query');
    expect(url.searchParams.get('query')).toContain('SELECT * FROM Customer');
    expect(url.searchParams.get('query')).toContain('STARTPOSITION 1 MAXRESULTS 50');
    expect(url.searchParams.get('minorversion')).toBe('70');
    expect(capturedAuth).toBe('Bearer fake.qbo.access');
  });

  it('advances the cursor on a full page (hasMore=true)', async () => {
    const tenant = await setupTenantWithQBOAuth();
    const customers = Array.from({ length: 50 }, (_, i) => ({
      Id: String(100 + i),
      DisplayName: `Customer ${i}`,
    }));
    const fakeFetch: typeof fetch = async () =>
      jsonResponse({ QueryResponse: { Customer: customers } });
    const importer = new QuickBooksImporter({
      signet: getSignet(),
      intuitOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    const result = await importer.fetchCustomers({ tenantId: tenant.id, pageSize: 50 });
    expect(result.hasMore).toBe(true);
    expect(result.nextCursor).toBe('51'); // 1 + 50
  });

  it('signals end of pagination on a partial page', async () => {
    const tenant = await setupTenantWithQBOAuth();
    const customers = Array.from({ length: 23 }, (_, i) => ({
      Id: String(100 + i),
      DisplayName: `Customer ${i}`,
    }));
    const fakeFetch: typeof fetch = async () =>
      jsonResponse({ QueryResponse: { Customer: customers } });
    const importer = new QuickBooksImporter({
      signet: getSignet(),
      intuitOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    const result = await importer.fetchCustomers({ tenantId: tenant.id, pageSize: 50 });
    expect(result.hasMore).toBe(false);
    expect(result.nextCursor).toBeNull();
  });

  it('throws a clear error when the realmId is missing from the vault', async () => {
    const tenant = await createTestTenant();
    // Token but no realmId — operator only got partway through OAuth.
    await getSignet().put({
      tenantId: tenant.id,
      vendor: 'intuit',
      credentialKey: 'oauth_access_token',
      value: 'fake',
    });
    const importer = new QuickBooksImporter({
      signet: getSignet(),
      intuitOauthProvider: stubProvider,
      fetchImpl: async () => jsonResponse({ QueryResponse: {} }),
    });
    await expect(importer.fetchCustomers({ tenantId: tenant.id })).rejects.toThrow(/realmId/);
  });

  it('throws on a non-OK QBO response', async () => {
    const tenant = await setupTenantWithQBOAuth();
    const fakeFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ Fault: { Error: [{ Message: 'auth' }] } }), {
        status: 401,
      });
    const importer = new QuickBooksImporter({
      signet: getSignet(),
      intuitOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    await expect(importer.fetchCustomers({ tenantId: tenant.id })).rejects.toThrow(/401/);
  });
});

describe('parseQBOCustomer', () => {
  it('preserves a trimmed raw snapshot for audit', () => {
    const parsed = parseQBOCustomer({
      Id: '7',
      DisplayName: 'Audit Test',
      PrimaryEmailAddr: { Address: 'audit@cust.example' },
      MetaData: { LastUpdatedTime: '2026-01-01T00:00:00Z' },
    });
    expect(parsed.raw).toMatchObject({
      Id: '7',
      DisplayName: 'Audit Test',
      PrimaryEmailAddr: { Address: 'audit@cust.example' },
    });
  });
});
