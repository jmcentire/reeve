// OAuth provider URL builders + token exchange shape. Token-exchange
// tests use a custom fetch impl so no real HTTP is involved.

import { describe, expect, it } from 'vitest';
import { GoogleOauthProvider } from '../../src/adapters/oauth/google.js';
import { IntuitOauthProvider } from '../../src/adapters/oauth/intuit.js';

describe('GoogleOauthProvider.buildAuthUrl', () => {
  const provider = new GoogleOauthProvider({
    clientId: 'gcp-client-id.apps.googleusercontent.com',
    clientSecret: 'GOCSPX-secret',
  });

  it('produces a Google consent URL with expected scopes and params', () => {
    const url = provider.buildAuthUrl({
      state: 'abc123',
      redirectUri: 'http://localhost:8080/auth/google/callback',
    });
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(parsed.searchParams.get('client_id')).toBe('gcp-client-id.apps.googleusercontent.com');
    expect(parsed.searchParams.get('redirect_uri')).toBe(
      'http://localhost:8080/auth/google/callback',
    );
    expect(parsed.searchParams.get('response_type')).toBe('code');
    expect(parsed.searchParams.get('state')).toBe('abc123');
    expect(parsed.searchParams.get('access_type')).toBe('offline');
    expect(parsed.searchParams.get('prompt')).toBe('consent');
    const scope = parsed.searchParams.get('scope') ?? '';
    expect(scope).toMatch(/calendar\.events/);
    expect(scope).toMatch(/gmail\.send/);
    expect(scope).toMatch(/gmail\.readonly/);
  });
});

describe('IntuitOauthProvider.buildAuthUrl', () => {
  const provider = new IntuitOauthProvider({
    clientId: 'AB-intuit-client',
    clientSecret: 'intuit-secret',
  });

  it('produces an Intuit consent URL with the QuickBooks accounting scope', () => {
    const url = provider.buildAuthUrl({
      state: 'xyz789',
      redirectUri: 'http://localhost:8080/auth/intuit/callback',
    });
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe('https://appcenter.intuit.com/connect/oauth2');
    expect(parsed.searchParams.get('client_id')).toBe('AB-intuit-client');
    expect(parsed.searchParams.get('redirect_uri')).toBe(
      'http://localhost:8080/auth/intuit/callback',
    );
    expect(parsed.searchParams.get('state')).toBe('xyz789');
    const scope = parsed.searchParams.get('scope') ?? '';
    expect(scope).toMatch(/com\.intuit\.quickbooks\.accounting/);
  });
});

describe('GoogleOauthProvider.exchangeCodeForTokens', () => {
  it('parses a successful token response', async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          access_token: 'ya29.test',
          refresh_token: '1//test',
          expires_in: 3599,
          scope: 'https://www.googleapis.com/auth/calendar.events openid email',
          token_type: 'Bearer',
          id_token: 'eyJ.fake.idtoken',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const provider = new GoogleOauthProvider({
      clientId: 'cid',
      clientSecret: 'csec',
      fetchImpl: fakeFetch,
    });
    const tokens = await provider.exchangeCodeForTokens({
      code: 'auth_code_123',
      redirectUri: 'http://localhost:8080/cb',
    });
    expect(tokens.accessToken).toBe('ya29.test');
    expect(tokens.refreshToken).toBe('1//test');
    expect(tokens.tokenType).toBe('Bearer');
    expect(tokens.idToken).toBe('eyJ.fake.idtoken');
    expect(tokens.expiresAt).toBeInstanceOf(Date);
    expect((tokens.expiresAt?.getTime() ?? 0) - Date.now()).toBeGreaterThan(3500_000);
  });

  it('throws on non-OK response', async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response('{"error":"invalid_grant"}', { status: 400 });
    const provider = new GoogleOauthProvider({
      clientId: 'cid',
      clientSecret: 'csec',
      fetchImpl: fakeFetch,
    });
    await expect(
      provider.exchangeCodeForTokens({ code: 'bad', redirectUri: 'http://localhost:8080/cb' }),
    ).rejects.toThrow(/google token exchange failed: 400/);
  });
});

describe('IntuitOauthProvider.exchangeCodeForTokens', () => {
  it('captures realmId from callbackParams into tokens.extra', async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          access_token: 'intuit.access',
          refresh_token: 'intuit.refresh',
          expires_in: 3599,
          scope: 'com.intuit.quickbooks.accounting',
          token_type: 'Bearer',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    const provider = new IntuitOauthProvider({
      clientId: 'cid',
      clientSecret: 'csec',
      fetchImpl: fakeFetch,
    });
    const tokens = await provider.exchangeCodeForTokens({
      code: 'auth_code',
      redirectUri: 'http://localhost:8080/cb',
      callbackParams: { realmId: '4620816365' },
    });
    expect(tokens.accessToken).toBe('intuit.access');
    expect(tokens.extra.realmId).toBe('4620816365');
  });

  it('uses HTTP Basic auth in the token request', async () => {
    let capturedAuth: string | undefined;
    const fakeFetch: typeof fetch = async (_url, init) => {
      const headers = new Headers(init?.headers as HeadersInit);
      capturedAuth = headers.get('Authorization') ?? undefined;
      return new Response(
        JSON.stringify({
          access_token: 'a',
          expires_in: 3600,
          scope: 's',
          token_type: 'Bearer',
        }),
        { status: 200 },
      );
    };
    const provider = new IntuitOauthProvider({
      clientId: 'my-id',
      clientSecret: 'my-secret',
      fetchImpl: fakeFetch,
    });
    await provider.exchangeCodeForTokens({ code: 'c', redirectUri: 'http://localhost/cb' });
    expect(capturedAuth).toBe(`Basic ${Buffer.from('my-id:my-secret').toString('base64')}`);
  });
});
