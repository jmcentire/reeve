// HTTP routes for Stripe Connect Express onboarding. The operator must be
// authenticated. Three routes:
//   POST /auth/stripe/connect — start onboarding
//   GET  /auth/stripe/refresh — operator clicked "refresh" mid-flow
//   GET  /auth/stripe/return  — operator returned from Stripe-hosted onboarding

import { Hono } from 'hono';
import type { PaymentsConnect } from '../../adapters/payments/interface.js';
import { logger } from '../../observability/logger.js';
import { appendAuthEvent } from '../../persistence/auth-events.js';
import type { SignetClient } from '../../signet/interface.js';
import { requireRole } from './middleware.js';

export interface StripeRoutesConfig {
  readonly paymentsConnect: PaymentsConnect;
  readonly signet: SignetClient;
  readonly baseUrl: string;
}

const VENDOR = 'stripe';
const CONNECTED_ACCOUNT_KEY = 'connected_account_id';

export function stripeRoutes(config: StripeRoutesConfig): Hono {
  const app = new Hono();

  // Stripe Connect onboarding wires the tenant's legal merchant-of-record
  // banking account. That is an owner-only decision (the same principle
  // operator-authority.ts encodes for policy changes), so every route in
  // the flow is gated to owner.
  app.post('/auth/stripe/connect', async (c) => {
    const auth = requireRole(c, ['owner']);
    if (auth instanceof Response) return auth;

    let connectedAccountId: string;
    const existing = await config.signet.get(auth.tenantId, VENDOR, CONNECTED_ACCOUNT_KEY);
    if (existing) {
      connectedAccountId = existing.value;
    } else {
      const account = await config.paymentsConnect.createConnectedAccount({
        email: auth.operator.email,
      });
      await config.signet.put({
        tenantId: auth.tenantId,
        vendor: VENDOR,
        credentialKey: CONNECTED_ACCOUNT_KEY,
        value: account.id,
      });
      connectedAccountId = account.id;
      await appendAuthEvent({
        eventType: 'stripe_connected_account_created',
        actor: `operator:${auth.operator.id}`,
        operatorId: auth.operator.id,
        tenantId: auth.tenantId,
        payload: { connected_account_id: account.id },
      });
    }

    const link = await config.paymentsConnect.createOnboardingLink({
      connectedAccountId,
      refreshUrl: `${config.baseUrl}/auth/stripe/refresh`,
      returnUrl: `${config.baseUrl}/auth/stripe/return`,
    });
    await appendAuthEvent({
      eventType: 'stripe_onboarding_link_issued',
      actor: `operator:${auth.operator.id}`,
      operatorId: auth.operator.id,
      tenantId: auth.tenantId,
      payload: { connected_account_id: connectedAccountId },
    });
    return c.redirect(link.url);
  });

  app.get('/auth/stripe/refresh', async (c) => {
    const auth = requireRole(c, ['owner']);
    if (auth instanceof Response) return auth;

    const stored = await config.signet.get(auth.tenantId, VENDOR, CONNECTED_ACCOUNT_KEY);
    if (!stored) {
      return c.redirect('/auth/stripe/connect');
    }
    const link = await config.paymentsConnect.createOnboardingLink({
      connectedAccountId: stored.value,
      refreshUrl: `${config.baseUrl}/auth/stripe/refresh`,
      returnUrl: `${config.baseUrl}/auth/stripe/return`,
    });
    return c.redirect(link.url);
  });

  app.get('/auth/stripe/return', async (c) => {
    const auth = requireRole(c, ['owner']);
    if (auth instanceof Response) return auth;

    const stored = await config.signet.get(auth.tenantId, VENDOR, CONNECTED_ACCOUNT_KEY);
    if (!stored) {
      logger.warn(
        { tenant_id: auth.tenantId, operator_id: auth.operator.id },
        'stripe return without stored connected account',
      );
      return c.redirect('/');
    }
    const account = await config.paymentsConnect.retrieveAccount(stored.value);
    await appendAuthEvent({
      eventType: 'stripe_onboarding_returned',
      actor: `operator:${auth.operator.id}`,
      operatorId: auth.operator.id,
      tenantId: auth.tenantId,
      payload: {
        connected_account_id: account.id,
        charges_enabled: account.chargesEnabled,
        payouts_enabled: account.payoutsEnabled,
        details_submitted: account.detailsSubmitted,
        requirements_due: account.requirementsCurrentlyDue,
      },
    });
    return c.redirect('/');
  });

  return app;
}
