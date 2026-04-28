// Intuit (QuickBooks Online) OAuth 2.0 provider. The token exchange uses
// HTTP Basic auth with client_id:client_secret. The OAuth callback also
// includes a `realmId` query parameter (the QBO company ID) which is NOT
// returned in the token response — caller is responsible for capturing it
// from callbackParams and storing alongside the tokens.

import type { BuildAuthUrlArgs, ExchangeCodeArgs, OauthProvider, TokenSet } from './interface.js';

const AUTH_URL = 'https://appcenter.intuit.com/connect/oauth2';
const TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';

const DEFAULT_SCOPES = ['com.intuit.quickbooks.accounting', 'openid', 'email'];

interface TokenResponse {
  readonly access_token?: string;
  readonly refresh_token?: string;
  readonly expires_in?: number;
  readonly x_refresh_token_expires_in?: number;
  readonly scope?: string;
  readonly token_type?: string;
  readonly id_token?: string;
}

export interface IntuitOauthConfig {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly scopes?: readonly string[];
  readonly fetchImpl?: typeof fetch;
}

export class IntuitOauthProvider implements OauthProvider {
  readonly vendor = 'intuit';
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: IntuitOauthConfig) {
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
    });
    const tokens = await this.postTokenRequest(body);
    // Capture realmId from callback params if present.
    const realmId = args.callbackParams?.realmId;
    if (realmId) {
      return { ...tokens, extra: { ...tokens.extra, realmId } };
    }
    return tokens;
  }

  async refreshAccessToken(refreshToken: string): Promise<TokenSet> {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });
    return this.postTokenRequest(body);
  }

  private async postTokenRequest(body: URLSearchParams): Promise<TokenSet> {
    const auth = Buffer.from(`${this.config.clientId}:${this.config.clientSecret}`).toString(
      'base64',
    );
    const res = await this.fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body,
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`intuit token exchange failed: ${res.status} ${text}`);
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
