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

export class OauthRefreshFailedError extends Error {
  override readonly cause: unknown;

  constructor(
    readonly vendor: string,
    cause: unknown,
  ) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`oauth refresh failed for ${vendor}; reconnect OAuth before retrying: ${detail}`);
    this.cause = cause;
    this.name = 'OauthRefreshFailedError';
  }
}

export type RefreshCredentialStore = Pick<SignetClient, 'get' | 'put'>;

// Optional capability implemented by the in-DB Signet stub. Alternate Signet
// backends can expose an equivalent primitive without changing the base
// SignetClient contract. The callback receives a transaction-bound credential
// store so the refreshed access token and rotated refresh token commit
// together.
export interface OauthRefreshCoordinator {
  withOauthRefreshLock<T>(args: {
    readonly tenantId: TenantId;
    readonly vendor: string;
    readonly fn: (store: RefreshCredentialStore) => Promise<T>;
  }): Promise<T>;
}

function isOauthRefreshCoordinator(
  signet: SignetClient,
): signet is SignetClient & OauthRefreshCoordinator {
  return (
    'withOauthRefreshLock' in signet &&
    typeof (signet as Partial<OauthRefreshCoordinator>).withOauthRefreshLock === 'function'
  );
}

function needsRefresh(expiresAt: Date | null, refreshWindow: number): boolean {
  return expiresAt ? expiresAt.getTime() - Date.now() < refreshWindow : false;
}

export async function ensureFreshAccessToken(args: EnsureFreshTokenArgs): Promise<string> {
  const refreshWindow = args.refreshIfWithinMs ?? DEFAULT_REFRESH_WINDOW_MS;
  const accessCred = await args.signet.get(args.tenantId, args.vendor, 'oauth_access_token');
  if (!accessCred) {
    throw new MissingCredentialError(args.vendor, 'oauth_access_token');
  }

  if (!needsRefresh(accessCred.expiresAt, refreshWindow)) {
    return accessCred.value;
  }

  if (isOauthRefreshCoordinator(args.signet)) {
    return args.signet.withOauthRefreshLock({
      tenantId: args.tenantId,
      vendor: args.vendor,
      fn: (store) =>
        refreshAccessTokenIfNeeded({ ...args, refreshIfWithinMs: refreshWindow }, store),
    });
  }

  return refreshAccessTokenIfNeeded({ ...args, refreshIfWithinMs: refreshWindow }, args.signet);
}

async function refreshAccessTokenIfNeeded(
  args: EnsureFreshTokenArgs,
  store: RefreshCredentialStore,
): Promise<string> {
  const refreshWindow = args.refreshIfWithinMs ?? DEFAULT_REFRESH_WINDOW_MS;
  // Re-read inside the lock. If another worker refreshed while this worker was
  // waiting, return the fresh token instead of calling the provider again.
  const accessCred = await store.get(args.tenantId, args.vendor, 'oauth_access_token');
  if (!accessCred) {
    throw new MissingCredentialError(args.vendor, 'oauth_access_token');
  }
  if (!needsRefresh(accessCred.expiresAt, refreshWindow)) {
    return accessCred.value;
  }

  const refreshCred = await store.get(args.tenantId, args.vendor, 'oauth_refresh_token');
  if (!refreshCred) {
    throw new MissingCredentialError(args.vendor, 'oauth_refresh_token');
  }

  let tokens: Awaited<ReturnType<OauthProvider['refreshAccessToken']>>;
  try {
    tokens = await args.oauthProvider.refreshAccessToken(refreshCred.value);
  } catch (err) {
    throw new OauthRefreshFailedError(args.vendor, err);
  }

  await store.put({
    tenantId: args.tenantId,
    vendor: args.vendor,
    credentialKey: 'oauth_access_token',
    value: tokens.accessToken,
    expiresAt: tokens.expiresAt,
  });
  if (tokens.refreshToken) {
    await store.put({
      tenantId: args.tenantId,
      vendor: args.vendor,
      credentialKey: 'oauth_refresh_token',
      value: tokens.refreshToken,
    });
  }
  return tokens.accessToken;
}
