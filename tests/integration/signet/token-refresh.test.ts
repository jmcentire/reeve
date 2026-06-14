// Token-refresh helper: returns the cached access token when fresh,
// refreshes via the OAuth provider when within the expiry window,
// rotates the refresh token if the provider returns a new one.

import { afterAll, describe, expect, it } from 'vitest';
import type { OauthProvider, TokenSet } from '../../../src/adapters/oauth/interface.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { getSignet } from '../../../src/signet/stub.js';
import {
  MissingCredentialError,
  type OauthRefreshCoordinator,
  OauthRefreshFailedError,
  ensureFreshAccessToken,
} from '../../../src/signet/token-refresh.js';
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

class MockOauthProvider implements OauthProvider {
  readonly vendor = 'google';
  refreshCalls = 0;
  refreshResponse: TokenSet = {
    accessToken: 'refreshed.access',
    refreshToken: 'rotated.refresh',
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    scope: 'gmail',
    tokenType: 'Bearer',
    idToken: null,
    extra: {},
  };
  buildAuthUrl(): string {
    throw new Error('not used');
  }
  exchangeCodeForTokens(): Promise<TokenSet> {
    throw new Error('not used');
  }
  async refreshAccessToken(_refreshToken: string): Promise<TokenSet> {
    this.refreshCalls += 1;
    return this.refreshResponse;
  }
}

class BlockingOauthProvider extends MockOauthProvider {
  private readonly firstStartedPromise: Promise<void>;
  private firstStartedResolve!: () => void;
  private readonly releasePromise: Promise<void>;
  private releaseResolve!: () => void;

  constructor() {
    super();
    this.firstStartedPromise = new Promise((resolve) => {
      this.firstStartedResolve = resolve;
    });
    this.releasePromise = new Promise((resolve) => {
      this.releaseResolve = resolve;
    });
  }

  async waitForFirstRefresh(): Promise<void> {
    await this.firstStartedPromise;
  }

  releaseFirstRefresh(): void {
    this.releaseResolve();
  }

  override async refreshAccessToken(_refreshToken: string): Promise<TokenSet> {
    this.refreshCalls += 1;
    this.firstStartedResolve();
    await this.releasePromise;
    return this.refreshResponse;
  }
}

describe('ensureFreshAccessToken', () => {
  it('returns the cached access token when not near expiry', async () => {
    const tenant = await createTestTenant();
    const signet = getSignet();
    const provider = new MockOauthProvider();
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_access_token',
      value: 'fresh.access',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000), // 1 hour from now
    });

    const token = await ensureFreshAccessToken({
      tenantId: tenant.id,
      vendor: 'google',
      signet,
      oauthProvider: provider,
    });
    expect(token).toBe('fresh.access');
    expect(provider.refreshCalls).toBe(0);
  });

  it('refreshes when access token is within the refresh window', async () => {
    const tenant = await createTestTenant();
    const signet = getSignet();
    const provider = new MockOauthProvider();
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_access_token',
      value: 'stale.access',
      expiresAt: new Date(Date.now() + 60 * 1000), // 1 minute from now → within 5-min window
    });
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_refresh_token',
      value: 'old.refresh',
    });

    const token = await ensureFreshAccessToken({
      tenantId: tenant.id,
      vendor: 'google',
      signet,
      oauthProvider: provider,
    });
    expect(token).toBe('refreshed.access');
    expect(provider.refreshCalls).toBe(1);

    // Vault should now hold the refreshed access token and the rotated refresh token.
    const access = mustBeDefined(await signet.get(tenant.id, 'google', 'oauth_access_token'));
    expect(access.value).toBe('refreshed.access');
    const refresh = mustBeDefined(await signet.get(tenant.id, 'google', 'oauth_refresh_token'));
    expect(refresh.value).toBe('rotated.refresh');
  });

  it('refreshes when access token has no expiresAt set (treats as fresh, not refreshed)', async () => {
    const tenant = await createTestTenant();
    const signet = getSignet();
    const provider = new MockOauthProvider();
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_access_token',
      value: 'no-expiry.access',
      expiresAt: null,
    });
    const token = await ensureFreshAccessToken({
      tenantId: tenant.id,
      vendor: 'google',
      signet,
      oauthProvider: provider,
    });
    // No expiry → can't tell when to refresh → trust it's fresh.
    expect(token).toBe('no-expiry.access');
    expect(provider.refreshCalls).toBe(0);
  });

  it('does not rotate refresh token when provider returns null refresh', async () => {
    const tenant = await createTestTenant();
    const signet = getSignet();
    const provider = new MockOauthProvider();
    provider.refreshResponse = { ...provider.refreshResponse, refreshToken: null };
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_access_token',
      value: 'stale',
      expiresAt: new Date(Date.now() + 60_000),
    });
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_refresh_token',
      value: 'kept.refresh',
    });
    await ensureFreshAccessToken({
      tenantId: tenant.id,
      vendor: 'google',
      signet,
      oauthProvider: provider,
    });
    const refresh = mustBeDefined(await signet.get(tenant.id, 'google', 'oauth_refresh_token'));
    expect(refresh.value).toBe('kept.refresh');
  });

  it('throws MissingCredentialError when no access token exists', async () => {
    const tenant = await createTestTenant();
    const signet = getSignet();
    const provider = new MockOauthProvider();
    await expect(
      ensureFreshAccessToken({
        tenantId: tenant.id,
        vendor: 'google',
        signet,
        oauthProvider: provider,
      }),
    ).rejects.toBeInstanceOf(MissingCredentialError);
  });

  it('throws MissingCredentialError when refresh is needed but no refresh token exists', async () => {
    const tenant = await createTestTenant();
    const signet = getSignet();
    const provider = new MockOauthProvider();
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_access_token',
      value: 'stale',
      expiresAt: new Date(Date.now() + 60_000),
    });
    await expect(
      ensureFreshAccessToken({
        tenantId: tenant.id,
        vendor: 'google',
        signet,
        oauthProvider: provider,
      }),
    ).rejects.toBeInstanceOf(MissingCredentialError);
  });

  it('coalesces concurrent refreshes behind a tenant/vendor lock', async () => {
    const tenant = await createTestTenant();
    const signet = getSignet();
    const provider = new BlockingOauthProvider();
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_access_token',
      value: 'stale',
      expiresAt: new Date(Date.now() + 60_000),
    });
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_refresh_token',
      value: 'old.refresh',
    });

    const first = ensureFreshAccessToken({
      tenantId: tenant.id,
      vendor: 'google',
      signet,
      oauthProvider: provider,
    });
    await provider.waitForFirstRefresh();
    const second = ensureFreshAccessToken({
      tenantId: tenant.id,
      vendor: 'google',
      signet,
      oauthProvider: provider,
    });
    provider.releaseFirstRefresh();

    await expect(Promise.all([first, second])).resolves.toEqual([
      'refreshed.access',
      'refreshed.access',
    ]);
    expect(provider.refreshCalls).toBe(1);
  });

  it('rolls back the token pair when refresh fails', async () => {
    const tenant = await createTestTenant();
    const signet = getSignet();
    const provider = new MockOauthProvider();
    provider.refreshAccessToken = async () => {
      throw new Error('invalid_grant');
    };
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_access_token',
      value: 'old.access',
      expiresAt: new Date(Date.now() + 60_000),
    });
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_refresh_token',
      value: 'old.refresh',
    });

    await expect(
      ensureFreshAccessToken({
        tenantId: tenant.id,
        vendor: 'google',
        signet,
        oauthProvider: provider,
      }),
    ).rejects.toBeInstanceOf(OauthRefreshFailedError);

    const access = mustBeDefined(await signet.get(tenant.id, 'google', 'oauth_access_token'));
    const refresh = mustBeDefined(await signet.get(tenant.id, 'google', 'oauth_refresh_token'));
    expect(access.value).toBe('old.access');
    expect(refresh.value).toBe('old.refresh');
  });

  it('rolls back both credential writes inside the refresh lock', async () => {
    const tenant = await createTestTenant();
    const signet = getSignet();
    const coordinator = signet as unknown as OauthRefreshCoordinator;
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_access_token',
      value: 'old.access',
      expiresAt: new Date(Date.now() + 60_000),
    });
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_refresh_token',
      value: 'old.refresh',
    });

    await expect(
      coordinator.withOauthRefreshLock({
        tenantId: tenant.id,
        vendor: 'google',
        fn: async (store) => {
          await store.put({
            tenantId: tenant.id,
            vendor: 'google',
            credentialKey: 'oauth_access_token',
            value: 'new.access',
            expiresAt: new Date(Date.now() + 60 * 60_000),
          });
          await store.put({
            tenantId: tenant.id,
            vendor: 'google',
            credentialKey: 'oauth_refresh_token',
            value: 'new.refresh',
          });
          throw new Error('rollback');
        },
      }),
    ).rejects.toThrow('rollback');

    const access = mustBeDefined(await signet.get(tenant.id, 'google', 'oauth_access_token'));
    const refresh = mustBeDefined(await signet.get(tenant.id, 'google', 'oauth_refresh_token'));
    expect(access.value).toBe('old.access');
    expect(refresh.value).toBe('old.refresh');
  });
});
