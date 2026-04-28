// Generic OAuth route factory. Each vendor (Google, Intuit) gets its own
// pair of routes (/auth/<vendor>/connect and /auth/<vendor>/callback)
// produced by this factory. Stripe Connect uses its own routes because
// the Connect Express flow is different from a vanilla OAuth 2.0 flow.

import { Hono } from 'hono';
import type { OauthProvider } from '../../adapters/oauth/interface.js';
import { logger } from '../../observability/logger.js';
import { appendAuthEvent } from '../../persistence/auth-events.js';
import { issueOauthState, redeemOauthState } from '../../persistence/oauth-states.js';
import type { SignetClient } from '../../signet/interface.js';
import { requireAuth } from './middleware.js';

export interface OauthRoutesConfig {
  readonly provider: OauthProvider;
  readonly signet: SignetClient;
  readonly baseUrl: string;
  // Additional callback query params we expect this vendor to forward
  // from the consent screen (e.g., 'realmId' for Intuit). These are
  // captured on callback and persisted in Signet for later use.
  readonly extraCallbackParams?: readonly string[];
}

export function oauthRoutes(config: OauthRoutesConfig): Hono {
  const app = new Hono();
  const { vendor } = config.provider;

  app.get(`/auth/${vendor}/connect`, async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;

    const redirectUri = `${config.baseUrl}/auth/${vendor}/callback`;
    const issued = await issueOauthState({
      tenantId: auth.tenantId,
      operatorId: auth.operator.id,
      vendor,
      redirectUri,
    });
    const url = config.provider.buildAuthUrl({ state: issued.state, redirectUri });

    await appendAuthEvent({
      eventType: `${vendor}_oauth_started`,
      actor: `operator:${auth.operator.id}`,
      operatorId: auth.operator.id,
      tenantId: auth.tenantId,
    });
    return c.redirect(url);
  });

  app.get(`/auth/${vendor}/callback`, async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;

    const code = c.req.query('code');
    const state = c.req.query('state');
    const oauthError = c.req.query('error');

    if (oauthError) {
      await appendAuthEvent({
        eventType: `${vendor}_oauth_denied`,
        actor: `operator:${auth.operator.id}`,
        operatorId: auth.operator.id,
        tenantId: auth.tenantId,
        payload: { error: oauthError, error_description: c.req.query('error_description') ?? null },
      });
      return c.redirect(`/?oauth_error=${encodeURIComponent(oauthError)}`);
    }
    if (!code || !state) {
      return c.redirect('/?oauth_error=missing_params');
    }

    const pending = await redeemOauthState({
      state,
      expectedOperatorId: auth.operator.id,
      expectedVendor: vendor,
    });
    if (!pending) {
      await appendAuthEvent({
        eventType: `${vendor}_oauth_state_invalid`,
        actor: `operator:${auth.operator.id}`,
        operatorId: auth.operator.id,
        tenantId: auth.tenantId,
      });
      return c.redirect('/?oauth_error=state');
    }

    // Capture vendor-specific callback params (e.g., realmId for Intuit).
    const callbackParams: Record<string, string> = {};
    for (const name of config.extraCallbackParams ?? []) {
      const value = c.req.query(name);
      if (value) callbackParams[name] = value;
    }

    let tokens: Awaited<ReturnType<typeof config.provider.exchangeCodeForTokens>>;
    try {
      tokens = await config.provider.exchangeCodeForTokens({
        code,
        redirectUri: pending.redirectUri,
        callbackParams,
      });
    } catch (err) {
      logger.error({ err, vendor }, 'oauth token exchange failed');
      await appendAuthEvent({
        eventType: `${vendor}_oauth_token_exchange_failed`,
        actor: `operator:${auth.operator.id}`,
        operatorId: auth.operator.id,
        tenantId: auth.tenantId,
      });
      return c.redirect('/?oauth_error=token_exchange');
    }

    // Store tokens in Signet vault.
    await config.signet.put({
      tenantId: auth.tenantId,
      vendor,
      credentialKey: 'oauth_access_token',
      value: tokens.accessToken,
      expiresAt: tokens.expiresAt,
    });
    if (tokens.refreshToken) {
      await config.signet.put({
        tenantId: auth.tenantId,
        vendor,
        credentialKey: 'oauth_refresh_token',
        value: tokens.refreshToken,
      });
    }
    if (tokens.scope) {
      await config.signet.put({
        tenantId: auth.tenantId,
        vendor,
        credentialKey: 'oauth_scope',
        value: tokens.scope,
      });
    }
    for (const [k, v] of Object.entries(tokens.extra)) {
      await config.signet.put({
        tenantId: auth.tenantId,
        vendor,
        credentialKey: k,
        value: v,
      });
    }

    await appendAuthEvent({
      eventType: `${vendor}_oauth_completed`,
      actor: `operator:${auth.operator.id}`,
      operatorId: auth.operator.id,
      tenantId: auth.tenantId,
      payload: {
        scope: tokens.scope,
        has_refresh_token: tokens.refreshToken !== null,
        ...(Object.keys(tokens.extra).length > 0 ? { extra: tokens.extra } : {}),
      },
    });
    return c.redirect('/');
  });

  return app;
}
