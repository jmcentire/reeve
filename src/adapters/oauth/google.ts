// Google OAuth 2.0 provider. Calendar + Gmail scopes. Offline access so
// we get a refresh token; prompt=consent so the user explicitly grants
// the scopes (rather than relying on a previous grant we can't audit).

import type { BuildAuthUrlArgs, ExchangeCodeArgs, OauthProvider, TokenSet } from './interface.js';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

const DEFAULT_SCOPES = [
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.readonly',
  'openid',
  'email',
];

interface TokenResponse {
  readonly access_token?: string;
  readonly refresh_token?: string;
  readonly expires_in?: number;
  readonly scope?: string;
  readonly token_type?: string;
  readonly id_token?: string;
}

export interface GoogleOauthConfig {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly scopes?: readonly string[];
  // Override fetch for tests.
  readonly fetchImpl?: typeof fetch;
}

export class GoogleOauthProvider implements OauthProvider {
  readonly vendor = 'google';
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: GoogleOauthConfig) {
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  buildAuthUrl(args: BuildAuthUrlArgs): string {
    const params = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: args.redirectUri,
      response_type: 'code',
      scope: (this.config.scopes ?? DEFAULT_SCOPES).join(' '),
      state: args.state,
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
    });
    return `${AUTH_URL}?${params.toString()}`;
  }

  async exchangeCodeForTokens(args: ExchangeCodeArgs): Promise<TokenSet> {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: args.code,
      redirect_uri: args.redirectUri,
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
    });
    return this.postTokenRequest(body);
  }

  async refreshAccessToken(refreshToken: string): Promise<TokenSet> {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
    });
    return this.postTokenRequest(body);
  }

  private async postTokenRequest(body: URLSearchParams): Promise<TokenSet> {
    const res = await this.fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body,
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`google token exchange failed: ${res.status} ${text}`);
    }
    const data = (await res.json()) as TokenResponse;
    return {
      accessToken: data.access_token ?? '',
      refreshToken: data.refresh_token ?? null,
      expiresAt: data.expires_in ? new Date(Date.now() + data.expires_in * 1000) : null,
      scope: data.scope ?? '',
      tokenType: data.token_type ?? 'Bearer',
      idToken: data.id_token ?? null,
      extra: {},
    };
  }
}
