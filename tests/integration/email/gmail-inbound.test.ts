// Gmail inbound fetcher. Uses fetchImpl injection so no real HTTP calls.
// Persistence + token refresh are exercised against real Postgres + the
// stub Signet vault.

import { afterAll, describe, expect, it } from 'vitest';
import { GmailInboundFetcher } from '../../../src/adapters/email/gmail-inbound.js';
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
  vendor: 'google',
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

function gmailListResponse(ids: { id: string; threadId: string }[]): Response {
  return new Response(JSON.stringify({ messages: ids }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function gmailMessageResponse(args: {
  id: string;
  threadId: string;
  from: string;
  to?: string;
  subject: string;
  bodyText?: string;
  bodyHtml?: string;
  internalDate?: number;
  inReplyTo?: string;
}): Response {
  const headers = [
    { name: 'From', value: args.from },
    { name: 'To', value: args.to ?? 'reeve-tenant@example.com' },
    { name: 'Subject', value: args.subject },
    ...(args.inReplyTo ? [{ name: 'In-Reply-To', value: args.inReplyTo }] : []),
  ];
  const parts = [
    ...(args.bodyText
      ? [
          {
            mimeType: 'text/plain',
            body: { data: Buffer.from(args.bodyText, 'utf8').toString('base64url') },
          },
        ]
      : []),
    ...(args.bodyHtml
      ? [
          {
            mimeType: 'text/html',
            body: { data: Buffer.from(args.bodyHtml, 'utf8').toString('base64url') },
          },
        ]
      : []),
  ];
  return new Response(
    JSON.stringify({
      id: args.id,
      threadId: args.threadId,
      historyId: '12345',
      internalDate: String(args.internalDate ?? Date.now()),
      payload: {
        mimeType: 'multipart/alternative',
        headers,
        parts,
      },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

async function setupTenantWithToken() {
  const tenant = await createTestTenant();
  const signet = getSignet();
  await signet.put({
    tenantId: tenant.id,
    vendor: 'google',
    credentialKey: 'oauth_access_token',
    value: 'fake.access.token',
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });
  return { tenant, signet };
}

describe('GmailInboundFetcher.fetch', () => {
  it('returns parsed messages from a list+get sequence', async () => {
    const { tenant } = await setupTenantWithToken();
    const t1 = Date.now() - 60_000;

    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : (input as URL).toString();
      if (url.includes('/messages?')) {
        return gmailListResponse([
          { id: 'msg-1', threadId: 'thr-A' },
          { id: 'msg-2', threadId: 'thr-A' },
        ]);
      }
      if (url.includes('/messages/msg-1')) {
        return gmailMessageResponse({
          id: 'msg-1',
          threadId: 'thr-A',
          from: 'Bob Customer <bob@customer.example>',
          subject: 'Need a plumber',
          bodyText: 'My sink is leaking.',
          internalDate: t1,
        });
      }
      if (url.includes('/messages/msg-2')) {
        return gmailMessageResponse({
          id: 'msg-2',
          threadId: 'thr-A',
          from: 'Bob Customer <bob@customer.example>',
          subject: 'Re: Need a plumber',
          bodyText: 'Sooner if possible.',
          internalDate: t1 + 30_000,
          inReplyTo: '<msg-1@mail.gmail.com>',
        });
      }
      throw new Error(`unexpected url: ${url}`);
    };

    const fetcher = new GmailInboundFetcher({
      signet: getSignet(),
      googleOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    const result = await fetcher.fetch({ tenantId: tenant.id });

    // Gmail returns most-recent first; we reverse so callers see oldest-first.
    expect(result.messages).toHaveLength(2);
    const first = mustBeDefined(result.messages[0]);
    const second = mustBeDefined(result.messages[1]);
    expect(first.externalId).toBe('msg-2'); // reversed: msg-2 was first in list, becomes first after reverse
    expect(second.externalId).toBe('msg-1');
    expect(first.fromAddress).toBe('bob@customer.example');
    expect(second.subject).toBe('Need a plumber');
    expect(second.bodyText).toBe('My sink is leaking.');
    expect(first.inReplyToExternalId).toBe('<msg-1@mail.gmail.com>');
    expect(first.externalThreadId).toBe('thr-A');
  });

  it('returns an empty result with cursor preserved when no new messages', async () => {
    const { tenant } = await setupTenantWithToken();
    const fakeFetch: typeof fetch = async () => new Response(JSON.stringify({}), { status: 200 });
    const fetcher = new GmailInboundFetcher({
      signet: getSignet(),
      googleOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    const result = await fetcher.fetch({ tenantId: tenant.id, cursor: '1700000000' });
    expect(result.messages).toHaveLength(0);
    expect(result.nextCursor).toBe('1700000000');
    expect(result.hasMore).toBe(false);
  });

  it('issues a Bearer token from the vault on every list call', async () => {
    const { tenant } = await setupTenantWithToken();
    let captured: string | undefined;
    const fakeFetch: typeof fetch = async (_input, init) => {
      captured = new Headers(init?.headers as HeadersInit).get('Authorization') ?? undefined;
      return new Response(JSON.stringify({}), { status: 200 });
    };
    const fetcher = new GmailInboundFetcher({
      signet: getSignet(),
      googleOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    await fetcher.fetch({ tenantId: tenant.id });
    expect(captured).toBe('Bearer fake.access.token');
  });

  it('uses after:<unix> in the query', async () => {
    const { tenant } = await setupTenantWithToken();
    let capturedUrl: string | undefined;
    const fakeFetch: typeof fetch = async (input) => {
      capturedUrl = typeof input === 'string' ? input : (input as URL).toString();
      return new Response(JSON.stringify({}), { status: 200 });
    };
    const fetcher = new GmailInboundFetcher({
      signet: getSignet(),
      googleOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    await fetcher.fetch({ tenantId: tenant.id, cursor: '1700000123' });
    const parsed = new URL(mustBeDefined(capturedUrl, 'capturedUrl'));
    expect(parsed.searchParams.get('q')).toBe('after:1700000123');
  });

  it('throws when the list call returns non-OK', async () => {
    const { tenant } = await setupTenantWithToken();
    const fakeFetch: typeof fetch = async () => new Response('Forbidden', { status: 403 });
    const fetcher = new GmailInboundFetcher({
      signet: getSignet(),
      googleOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    await expect(fetcher.fetch({ tenantId: tenant.id })).rejects.toThrow(
      /messages\.list failed: 403/,
    );
  });
});
