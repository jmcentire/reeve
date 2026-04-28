// Integration tests for the polling orchestration:
//   - listTenantsWithVendor (cross-tenant query that bypasses RLS)
//   - pollAllTenantsForEmail (the cycle handler invoked by pg-boss every 60s)
//
// The cycle handler operates across ALL tenants in the database, so these
// tests assert on set membership for the tenants they create rather than
// on global totals — that keeps the suite robust to leaked rows from
// crashed prior test runs.

import { afterAll, describe, expect, it } from 'vitest';
import type {
  FetchInboundArgs,
  FetchInboundResult,
  InboundEmailFetcher,
  InboundEmailMessage,
} from '../../../src/adapters/email/inbound-interface.js';
import type { TenantId } from '../../../src/domain/types.js';
import { listTenantsWithVendor, pollAllTenantsForEmail } from '../../../src/jobs/poll-gmail.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { withTenant } from '../../../src/persistence/tenant-context.js';
import {
  getPollingState,
  recordPollingFailure,
} from '../../../src/persistence/tenant-polling-state.js';
import { getSignet } from '../../../src/signet/stub.js';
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

async function giveTenantGoogleCreds(tenantId: TenantId): Promise<void> {
  const signet = getSignet();
  await signet.put({
    tenantId,
    vendor: 'google',
    credentialKey: 'oauth_access_token',
    value: 'fake-access-token',
  });
  await signet.put({
    tenantId,
    vendor: 'google',
    credentialKey: 'oauth_refresh_token',
    value: 'fake-refresh-token',
  });
}

class StaticFetcher implements InboundEmailFetcher {
  readonly vendor = 'google';
  fetchedFor: string[] = [];
  constructor(
    private readonly buildBatch: (tenantId: string) => {
      messages: readonly InboundEmailMessage[];
      nextCursor: string;
    },
  ) {}
  async fetch(args: FetchInboundArgs): Promise<FetchInboundResult> {
    this.fetchedFor.push(args.tenantId as string);
    const batch = this.buildBatch(args.tenantId as string);
    return { messages: batch.messages, nextCursor: batch.nextCursor, hasMore: false };
  }
}

function buildMessage(tenantTag: string, n: number): InboundEmailMessage {
  return {
    externalId: `${tenantTag}-msg-${n}`,
    externalThreadId: `${tenantTag}-thr-${n}`,
    from: `Customer <c${n}@cust.example>`,
    fromAddress: `c${n}@cust.example`,
    to: ['op@example.com'],
    subject: 'hello',
    bodyText: 'hi',
    bodyHtml: null,
    receivedAt: new Date(),
    inReplyToExternalId: null,
    raw: {},
  };
}

describe('listTenantsWithVendor', () => {
  it('includes tenants that have a credential row for (vendor, key)', async () => {
    const tA = await createTestTenant('A');
    const tB = await createTestTenant('B');
    const tC = await createTestTenant('C');

    await giveTenantGoogleCreds(tA.id);
    await giveTenantGoogleCreds(tC.id);
    // tB has only stripe creds, not google.
    await getSignet().put({
      tenantId: tB.id,
      vendor: 'stripe',
      credentialKey: 'oauth_access_token',
      value: 'irrelevant',
    });

    const ids = new Set(await listTenantsWithVendor('google', 'oauth_access_token'));
    expect(ids.has(tA.id)).toBe(true);
    expect(ids.has(tC.id)).toBe(true);
    expect(ids.has(tB.id)).toBe(false);
  });

  it('does not include tenants that have a different credential key', async () => {
    const t = await createTestTenant();
    await getSignet().put({
      tenantId: t.id,
      vendor: 'google',
      credentialKey: 'oauth_refresh_token',
      value: 'rt',
    });
    const ids = new Set(await listTenantsWithVendor('google', 'oauth_access_token'));
    expect(ids.has(t.id)).toBe(false);
  });

  it('returns each tenant once even with overlapping vendor rows', async () => {
    const t = await createTestTenant();
    await giveTenantGoogleCreds(t.id);
    const ids = await listTenantsWithVendor('google', 'oauth_access_token');
    const occurrences = ids.filter((id) => id === t.id).length;
    expect(occurrences).toBe(1);
  });
});

describe('pollAllTenantsForEmail', () => {
  it('polls a healthy tenant and records ingestion', async () => {
    const t = await createTestTenant('healthy');
    await giveTenantGoogleCreds(t.id);

    const fetcher = new StaticFetcher((tid) => ({
      messages: [buildMessage(tid.slice(0, 4), 1)],
      nextCursor: '100',
    }));
    await pollAllTenantsForEmail({ fetcher });

    // The fetcher must have been called for our tenant exactly once.
    const ours = fetcher.fetchedFor.filter((id) => id === t.id);
    expect(ours).toHaveLength(1);

    // And the polling state for our tenant should reflect the success.
    const state = await getPollingState(t.id, 'google', 'gmail_inbound');
    expect(state?.cursor).toBe('100');
    expect(state?.consecutiveErrors).toBe(0);
  });

  it('skips a tenant inside its backoff window', async () => {
    const t = await createTestTenant('backoff');
    await giveTenantGoogleCreds(t.id);
    // One recorded failure → 2-minute backoff window starting now.
    await recordPollingFailure(t.id, 'google', 'gmail_inbound', 'previous failure');

    const fetcher = new StaticFetcher(() => ({ messages: [], nextCursor: 'X' }));
    await pollAllTenantsForEmail({ fetcher });

    expect(fetcher.fetchedFor.filter((id) => id === t.id)).toHaveLength(0);
  });

  it('polls some tenants and skips others in the same cycle', async () => {
    const tHealthy = await createTestTenant('mix-healthy');
    const tBackoff = await createTestTenant('mix-backoff');
    await giveTenantGoogleCreds(tHealthy.id);
    await giveTenantGoogleCreds(tBackoff.id);
    await recordPollingFailure(tBackoff.id, 'google', 'gmail_inbound', 'failed before');

    const fetcher = new StaticFetcher((tid) => ({
      messages: [buildMessage(tid.slice(0, 4), 1)],
      nextCursor: '200',
    }));
    await pollAllTenantsForEmail({ fetcher });

    expect(fetcher.fetchedFor).toContain(tHealthy.id);
    expect(fetcher.fetchedFor).not.toContain(tBackoff.id);
  });

  it('captures per-tenant failures without breaking other tenants', async () => {
    const tFail = await createTestTenant('fail');
    const tOk = await createTestTenant('ok');
    await giveTenantGoogleCreds(tFail.id);
    await giveTenantGoogleCreds(tOk.id);

    const fetcher: InboundEmailFetcher = {
      vendor: 'google',
      fetch: async (args) => {
        if (args.tenantId === tFail.id) throw new Error('gmail down for this tenant');
        return {
          messages: [buildMessage('ok', 1)],
          nextCursor: '300',
          hasMore: false,
        };
      },
    };
    const result = await pollAllTenantsForEmail({ fetcher });

    // The error for our failing tenant must surface in the result.
    const ourError = result.errors.find((e) => e.tenantId === tFail.id);
    expect(ourError).toBeDefined();
    expect(ourError?.error).toMatch(/gmail down/);

    // The failing tenant should now have a polling failure recorded — that
    // bookkeeping is what arms the backoff for the next cycle.
    const failState = await getPollingState(tFail.id, 'google', 'gmail_inbound');
    expect(failState?.consecutiveErrors).toBe(1);
    // The healthy tenant should have advanced its cursor and stayed healthy.
    const okState = await getPollingState(tOk.id, 'google', 'gmail_inbound');
    expect(okState?.cursor).toBe('300');
    expect(okState?.consecutiveErrors).toBe(0);
  });

  it('does not fetch for tenants without google credentials', async () => {
    const tWith = await createTestTenant('with-creds');
    const tWithout = await createTestTenant('no-creds');
    await giveTenantGoogleCreds(tWith.id);
    // tWithout deliberately has no creds.

    const fetcher = new StaticFetcher(() => ({ messages: [], nextCursor: '0' }));
    await pollAllTenantsForEmail({ fetcher });

    expect(fetcher.fetchedFor).toContain(tWith.id);
    expect(fetcher.fetchedFor).not.toContain(tWithout.id);

    // And no polling state row should exist for tWithout.
    const stateRowCount = await withTenant(tWithout.id, async (client) => {
      const r = await client.query<{ c: string }>('SELECT count(*) AS c FROM tenant_polling_state');
      return Number.parseInt(r.rows[0]?.c ?? '0', 10);
    });
    expect(stateRowCount).toBe(0);
  });
});
