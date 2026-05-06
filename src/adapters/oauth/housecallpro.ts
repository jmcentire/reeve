// PROVISIONAL: public Housecall Pro help docs currently describe MAX-plan
// API-key access, not a public third-party OAuth app flow. Do not wire this
// provider into production until HCP partner docs or a design-partner account
// verifies the authorize/token endpoints and scopes below.
//
// Housecall Pro OAuth 2.0 provider. Mirrors the Intuit pattern.
//
// HCP's developer docs: https://docs.housecallpro.com/.  V1 production
// authorize endpoint and token endpoint pulled from the published
// OAuth 2.0 flow. When the docs change, only the constants here need
// updating — the OauthProvider interface stays.
//
// Scopes Reeve requests: customers:read,write jobs:read,write
// employees:read estimates:read.  Adapter operations only need a
// subset; the rest is forward-looking for v0.5+ tools.

import type { BuildAuthUrlArgs, ExchangeCodeArgs, OauthProvider, TokenSet } from './interface.js';

const AUTH_URL = 'https://app.housecallpro.com/oauth/authorize';
const TOKEN_URL = 'https://api.housecallpro.com/oauth/token';

const DEFAULT_SCOPES = [
  'customers:read',
  'customers:write',
  'jobs:read',
  'jobs:write',
  'employees:read',
  'estimates:read',
];

interface TokenResponse {
  readonly access_token?: string;
  readonly refresh_token?: string;
  readonly expires_in?: number;
  readonly scope?: string;
  readonly token_type?: string;
  readonly company_id?: string;
}

export interface HousecallProOauthConfig {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly scopes?: readonly string[];
  readonly fetchImpl?: typeof fetch;
}

export class HousecallProOauthProvider implements OauthProvider {
  readonly vendor = 'housecallpro';
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: HousecallProOauthConfig) {
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  buildAuthUrl(args: BuildAuthUrlArgs): string {
    const params = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: args.redirectUri,
      response_type: 'code',
      scope: (this.config.scopes ?? DEFAULT_SCOPES).join(' '),
      state: args.state,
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
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body,
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`housecallpro token exchange failed: ${res.status} ${text}`);
    }
    const data = (await res.json()) as TokenResponse;
    const extra: Record<string, string> = {};
    if (data.company_id) extra.company_id = data.company_id;
    return {
      accessToken: data.access_token ?? '',
      refreshToken: data.refresh_token ?? null,
      expiresAt: data.expires_in ? new Date(Date.now() + data.expires_in * 1000) : null,
      scope: data.scope ?? '',
      tokenType: data.token_type ?? 'Bearer',
      idToken: null,
      extra,
    };
  }
}
