// Generic OAuth token-refresh helper. Works for any vendor whose
// credentials live in the Signet vault under the keys `oauth_access_token`
// and `oauth_refresh_token`.
//
// Refreshes proactively when the access token is within `refreshIfWithinMs`
// of expiry (default 5 minutes). Stores the new tokens back in the vault.
// Some vendors rotate the refresh token on use (Google does); others don't
// (Intuit refresh tokens are valid for 100 days). We always overwrite if
// the refresh response includes a new refresh token.

import type { OauthProvider } from '../adapters/oauth/interface.js';
import type { TenantId } from '../domain/types.js';
import type { SignetClient } from './interface.js';

// Exported so the F-001 capability preflight (signet/stub.ts) can deny using
// the SAME window: a near-expiry access token with no refresh token must fail
// preflight, not pass and then fail here at dispatch (kindex bcee77cdbd03).
export const DEFAULT_REFRESH_WINDOW_MS = 5 * 60 * 1000;

export interface EnsureFreshTokenArgs {
  readonly tenantId: TenantId;
  readonly vendor: string;
  readonly signet: SignetClient;
  readonly oauthProvider: OauthProvider;
  readonly refreshIfWithinMs?: number;
}

export class MissingCredentialError extends Error {
  constructor(
    public readonly vendor: string,
    public readonly key: string,
  ) {
    super(`signet vault missing ${vendor}.${key}`);
    this.name = 'MissingCredentialError';
  }
}

export async function ensureFreshAccessToken(args: EnsureFreshTokenArgs): Promise<string> {
  const accessCred = await args.signet.get(args.tenantId, args.vendor, 'oauth_access_token');
  if (!accessCred) {
    throw new MissingCredentialError(args.vendor, 'oauth_access_token');
  }
  const refreshWindow = args.refreshIfWithinMs ?? DEFAULT_REFRESH_WINDOW_MS;
  const needsRefresh = accessCred.expiresAt
    ? accessCred.expiresAt.getTime() - Date.now() < refreshWindow
    : false;

  if (!needsRefresh) {
    return accessCred.value;
  }

  const refreshCred = await args.signet.get(args.tenantId, args.vendor, 'oauth_refresh_token');
  if (!refreshCred) {
    throw new MissingCredentialError(args.vendor, 'oauth_refresh_token');
  }

  const tokens = await args.oauthProvider.refreshAccessToken(refreshCred.value);
  await args.signet.put({
    tenantId: args.tenantId,
    vendor: args.vendor,
    credentialKey: 'oauth_access_token',
    value: tokens.accessToken,
    expiresAt: tokens.expiresAt,
  });
  if (tokens.refreshToken) {
    await args.signet.put({
      tenantId: args.tenantId,
      vendor: args.vendor,
      credentialKey: 'oauth_refresh_token',
      value: tokens.refreshToken,
    });
  }
  return tokens.accessToken;
}
