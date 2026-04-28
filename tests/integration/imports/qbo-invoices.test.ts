// QBO invoice adapter tests. fetchImpl injection so no real HTTP;
// signet vault primed. Pins down: query construction, multi-line
// parsing, currency-to-cents conversion, status derivation, billable-
// line filtering.

import { afterAll, describe, expect, it } from 'vitest';
import { QuickBooksImporter, parseQBOInvoice } from '../../../src/adapters/imports/qbo.js';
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

async function setupTenant() {
  const tenant = await createTestTenant();
  const signet = getSignet();
  await signet.put({
    tenantId: tenant.id,
    vendor: 'intuit',
    credentialKey: 'oauth_access_token',
    value: 'fake.qbo.access',
  });
  await signet.put({
    tenantId: tenant.id,
    vendor: 'intuit',
    credentialKey: 'realmId',
    value: '9999',
  });
  return tenant;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('QuickBooksImporter.fetchInvoices', () => {
  it('parses an invoice with multiple billable lines', async () => {
    const tenant = await setupTenant();
    const fakeFetch: typeof fetch = async () =>
      jsonResponse({
        QueryResponse: {
          Invoice: [
            {
              Id: '101',
              DocNumber: 'INV-001',
              TxnDate: '2026-04-15',
              DueDate: '2026-05-15',
              TotalAmt: 450.0,
              Balance: 0.0,
              CustomerRef: { value: '42', name: 'Bob Customer' },
              MetaData: { LastUpdatedTime: '2026-04-15T12:00:00-05:00' },
              Line: [
                {
                  LineNum: 1,
                  Amount: 300.0,
                  DetailType: 'SalesItemLineDetail',
                  Description: 'Sink repair',
                  SalesItemLineDetail: {
                    ItemRef: { value: 'svc-1', name: 'Plumbing labor' },
                    Qty: 2,
                    UnitPrice: 150.0,
                    ServiceDate: '2026-04-14',
                  },
                },
                {
                  LineNum: 2,
                  Amount: 150.0,
                  DetailType: 'SalesItemLineDetail',
                  Description: 'Faucet',
                  SalesItemLineDetail: {
                    ItemRef: { value: 'mat-7', name: 'Faucet replacement' },
                    Qty: 1,
                    UnitPrice: 150.0,
                  },
                },
                {
                  // Subtotal-style noise we should drop.
                  LineNum: 3,
                  Amount: 0,
                  DetailType: 'SubTotalLineDetail',
                },
              ],
            },
          ],
        },
      });

    const importer = new QuickBooksImporter({
      signet: getSignet(),
      intuitOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    const result = await importer.fetchInvoices({ tenantId: tenant.id });
    expect(result.invoices).toHaveLength(1);
    const inv = mustBeDefined(result.invoices[0]);
    expect(inv.externalId).toBe('101');
    expect(inv.docNumber).toBe('INV-001');
    expect(inv.externalCustomerId).toBe('42');
    expect(inv.totalCents).toBe(45000);
    expect(inv.balanceCents).toBe(0);
    expect(inv.status).toBe('paid');
    // Two billable lines; subtotal noise filtered out.
    expect(inv.lines).toHaveLength(2);
    expect(inv.lines[0]).toMatchObject({
      lineNumber: 1,
      externalItemName: 'Plumbing labor',
      quantity: 2,
      unitPriceCents: 15000,
      amountCents: 30000,
      serviceDate: '2026-04-14',
    });
  });

  it('derives partial / unpaid / paid status from Balance vs TotalAmt', async () => {
    expect(parseQBOInvoice({ Id: '1', TotalAmt: 100.0, Balance: 0 }).status).toBe('paid');
    expect(parseQBOInvoice({ Id: '2', TotalAmt: 100.0, Balance: 100.0 }).status).toBe('unpaid');
    expect(parseQBOInvoice({ Id: '3', TotalAmt: 100.0, Balance: 40.0 }).status).toBe('partial');
    expect(parseQBOInvoice({ Id: '4', TotalAmt: 100.0, Balance: 0, Voided: true }).status).toBe(
      'void',
    );
    expect(parseQBOInvoice({ Id: '5', TotalAmt: 0, Balance: 0 }).status).toBe('unknown');
  });

  it('queries the Invoice table and includes minorversion', async () => {
    const tenant = await setupTenant();
    let capturedUrl: string | undefined;
    const fakeFetch: typeof fetch = async (input) => {
      capturedUrl = typeof input === 'string' ? input : (input as URL).toString();
      return jsonResponse({ QueryResponse: {} });
    };
    const importer = new QuickBooksImporter({
      signet: getSignet(),
      intuitOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    await importer.fetchInvoices({ tenantId: tenant.id, pageSize: 100 });
    const url = new URL(mustBeDefined(capturedUrl));
    expect(url.searchParams.get('query')).toContain('SELECT * FROM Invoice');
    expect(url.searchParams.get('query')).toContain('STARTPOSITION 1 MAXRESULTS 100');
    expect(url.searchParams.get('minorversion')).toBe('70');
  });

  it('paginates with the same offset cursor convention as customers', async () => {
    const tenant = await setupTenant();
    const invoices = Array.from({ length: 50 }, (_, i) => ({
      Id: String(1000 + i),
      TotalAmt: 100,
      Line: [],
    }));
    const fakeFetch: typeof fetch = async () =>
      jsonResponse({ QueryResponse: { Invoice: invoices } });
    const importer = new QuickBooksImporter({
      signet: getSignet(),
      intuitOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    const result = await importer.fetchInvoices({ tenantId: tenant.id, pageSize: 50 });
    expect(result.hasMore).toBe(true);
    expect(result.nextCursor).toBe('51');
  });

  it('handles a missing LineNum by falling back to the array index', () => {
    const inv = parseQBOInvoice({
      Id: '7',
      TotalAmt: 200,
      Line: [
        {
          // LineNum omitted on purpose.
          Amount: 100,
          DetailType: 'SalesItemLineDetail',
          Description: 'no-num line',
          SalesItemLineDetail: {
            ItemRef: { value: 'a', name: 'A' },
            UnitPrice: 100,
          },
        },
        {
          LineNum: 99,
          Amount: 100,
          DetailType: 'SalesItemLineDetail',
          Description: 'with-num line',
          SalesItemLineDetail: {
            ItemRef: { value: 'b', name: 'B' },
            UnitPrice: 100,
          },
        },
      ],
    });
    expect(inv.lines.map((l) => l.lineNumber)).toEqual([1, 99]);
  });

  it('converts decimal currency to integer cents without floating-point drift', () => {
    const inv = parseQBOInvoice({
      Id: '8',
      TotalAmt: 199.99,
      Balance: 0,
      Line: [
        {
          LineNum: 1,
          Amount: 199.99,
          DetailType: 'SalesItemLineDetail',
          Description: 'odd-cents',
          SalesItemLineDetail: {
            ItemRef: { value: 'x', name: 'X' },
            Qty: 1,
            UnitPrice: 199.99,
          },
        },
      ],
    });
    expect(inv.totalCents).toBe(19999);
    expect(inv.lines[0]?.unitPriceCents).toBe(19999);
    expect(inv.lines[0]?.amountCents).toBe(19999);
  });
});
