// Gmail outbound: RFC 5322 build + base64url + send. Persistence + token
// refresh use real Postgres + the stub Signet vault; HTTP is mocked.

import { afterAll, describe, expect, it } from 'vitest';
import { GmailTenantSender, buildRfc5322 } from '../../../src/adapters/email/gmail-outbound.js';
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
    expiresAt: new Date(Date.now() + 3600_000),
    scope: '',
    tokenType: 'Bearer',
    idToken: null,
    extra: {},
  }),
};

describe('buildRfc5322', () => {
  it('builds a minimal text-only message', () => {
    const raw = buildRfc5322({
      to: 'bob@customer.example',
      subject: 'Hello',
      bodyText: 'How is your sink?',
    });
    expect(raw).toContain('To: bob@customer.example');
    expect(raw).toContain('Subject: Hello');
    expect(raw).toContain('Content-Type: text/plain; charset=utf-8');
    expect(raw).toContain('How is your sink?');
    expect(raw).not.toContain('From:'); // Gmail fills in
  });

  it('includes CC when provided', () => {
    const raw = buildRfc5322({
      to: 'bob@customer.example',
      cc: ['team@bobsplumbing.example'],
      subject: 'Hello',
      bodyText: 'body',
    });
    expect(raw).toContain('Cc: team@bobsplumbing.example');
  });

  it('threads via In-Reply-To and References when inReplyToMessageId is present', () => {
    const raw = buildRfc5322({
      to: 'bob@customer.example',
      subject: 'Re: Hello',
      bodyText: 'Tomorrow at 2pm works.',
      inReplyToMessageId: '<original@gmail.com>',
    });
    expect(raw).toContain('In-Reply-To: <original@gmail.com>');
    expect(raw).toContain('References: <original@gmail.com>');
  });

  it('wraps a bare message-id with angle brackets', () => {
    const raw = buildRfc5322({
      to: 'x@y.example',
      subject: 'r',
      bodyText: 'b',
      inReplyToMessageId: 'no-angles@gmail.com',
    });
    expect(raw).toContain('In-Reply-To: <no-angles@gmail.com>');
  });

  it('encodes non-ASCII subjects as RFC 2047 base64', () => {
    const raw = buildRfc5322({
      to: 'x@y.example',
      subject: 'Hügen Lüne ☎',
      bodyText: 'b',
    });
    expect(raw).toContain('Subject: =?utf-8?B?');
  });
});

describe('GmailTenantSender.send', () => {
  async function setupTenant() {
    const tenant = await createTestTenant();
    const signet = getSignet();
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_access_token',
      value: 'fake.access',
      expiresAt: new Date(Date.now() + 3600_000),
    });
    return tenant;
  }

  it('sends an encoded message and returns Gmail ids', async () => {
    const tenant = await setupTenant();
    let captured: { url: string; method: string; body: string } | undefined;
    const fakeFetch: typeof fetch = async (input, init) => {
      captured = {
        url: typeof input === 'string' ? input : (input as URL).toString(),
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? init.body : '',
      };
      return new Response(JSON.stringify({ id: 'gmail-msg-1', threadId: 'gmail-thr-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const sender = new GmailTenantSender({
      signet: getSignet(),
      googleOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    const result = await sender.send({
      tenantId: tenant.id,
      message: {
        to: 'bob@customer.example',
        subject: 'Tuesday at 2pm works',
        bodyText: 'Confirmed.',
        externalThreadId: 'gmail-thr-1',
      },
    });

    expect(result.externalId).toBe('gmail-msg-1');
    expect(result.externalThreadId).toBe('gmail-thr-1');

    const cap = mustBeDefined(captured);
    expect(cap.method).toBe('POST');
    expect(cap.url).toBe('https://gmail.googleapis.com/gmail/v1/users/me/messages/send');

    const payload = JSON.parse(cap.body) as { raw: string; threadId?: string };
    expect(payload.threadId).toBe('gmail-thr-1');
    const decoded = Buffer.from(payload.raw, 'base64url').toString('utf8');
    expect(decoded).toContain('To: bob@customer.example');
    expect(decoded).toContain('Subject: Tuesday at 2pm works');
    expect(decoded).toContain('Confirmed.');
  });

  it('passes Bearer token from the vault', async () => {
    const tenant = await setupTenant();
    let auth: string | undefined;
    const fakeFetch: typeof fetch = async (_input, init) => {
      auth = new Headers(init?.headers as HeadersInit).get('Authorization') ?? undefined;
      return new Response(JSON.stringify({ id: 'm', threadId: 't' }), { status: 200 });
    };
    const sender = new GmailTenantSender({
      signet: getSignet(),
      googleOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    await sender.send({
      tenantId: tenant.id,
      message: { to: 'x@y.example', subject: 's', bodyText: 'b' },
    });
    expect(auth).toBe('Bearer fake.access');
  });

  it('omits threadId when not provided (new thread)', async () => {
    const tenant = await setupTenant();
    let body = '';
    const fakeFetch: typeof fetch = async (_input, init) => {
      body = typeof init?.body === 'string' ? init.body : '';
      return new Response(JSON.stringify({ id: 'm', threadId: 't' }), { status: 200 });
    };
    const sender = new GmailTenantSender({
      signet: getSignet(),
      googleOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    await sender.send({
      tenantId: tenant.id,
      message: { to: 'x@y.example', subject: 's', bodyText: 'b' },
    });
    const payload = JSON.parse(body) as { raw: string; threadId?: string };
    expect(payload.threadId).toBeUndefined();
  });

  it('throws on non-OK response with vendor error message', async () => {
    const tenant = await setupTenant();
    const fakeFetch: typeof fetch = async () =>
      new Response('{"error":{"message":"Insufficient permission"}}', { status: 403 });
    const sender = new GmailTenantSender({
      signet: getSignet(),
      googleOauthProvider: stubProvider,
      fetchImpl: fakeFetch,
    });
    await expect(
      sender.send({
        tenantId: tenant.id,
        message: { to: 'x@y.example', subject: 's', bodyText: 'b' },
      }),
    ).rejects.toThrow(/messages\.send failed: 403/);
  });
});
