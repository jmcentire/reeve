// Stripe Connect Express adapter. Domain code never imports the Stripe
// SDK directly; only this adapter does. Production and sandbox both go
// through the same code path; the difference is the API key
// (sk_live_... vs sk_test_...).

import Stripe from 'stripe';
import type {
  ConnectedAccountSummary,
  CreateConnectedAccountArgs,
  OnboardingLink,
  PaymentsConnect,
} from './interface.js';

export interface StripeConnectAdapterConfig {
  readonly secretKey: string; // sk_live_... or sk_test_... (or rk_*)
  readonly apiVersion?: Stripe.LatestApiVersion;
}

export class StripeConnectAdapter implements PaymentsConnect {
  private readonly client: Stripe;

  constructor(config: StripeConnectAdapterConfig) {
    this.client = new Stripe(config.secretKey, {
      apiVersion: config.apiVersion ?? ('2025-09-30.clover' as Stripe.LatestApiVersion),
    });
  }

  async createConnectedAccount(args: CreateConnectedAccountArgs): Promise<ConnectedAccountSummary> {
    // GAP-F-007: pass the idempotency key as a Stripe request option so a
    // retried create returns the original account instead of billing for
    // a second one. Stripe's RequestOptions second-arg carries it.
    const options: Stripe.RequestOptions | undefined = args.idempotencyKey
      ? { idempotencyKey: args.idempotencyKey }
      : undefined;
    const account = await this.client.accounts.create(
      {
        type: 'express',
        email: args.email,
        country: args.country ?? 'US',
        capabilities: {
          card_payments: { requested: true },
          transfers: { requested: true },
        },
      },
      options,
    );
    return toSummary(account);
  }

  async retrieveAccount(connectedAccountId: string): Promise<ConnectedAccountSummary> {
    const account = await this.client.accounts.retrieve(connectedAccountId);
    return toSummary(account);
  }

  async createOnboardingLink(args: {
    connectedAccountId: string;
    refreshUrl: string;
    returnUrl: string;
  }): Promise<OnboardingLink> {
    const link = await this.client.accountLinks.create({
      account: args.connectedAccountId,
      refresh_url: args.refreshUrl,
      return_url: args.returnUrl,
      type: 'account_onboarding',
    });
    return {
      url: link.url,
      expiresAt: new Date(link.expires_at * 1000),
    };
  }
}

function toSummary(account: Stripe.Account): ConnectedAccountSummary {
  return {
    id: account.id,
    email: account.email,
    chargesEnabled: account.charges_enabled ?? false,
    payoutsEnabled: account.payouts_enabled ?? false,
    detailsSubmitted: account.details_submitted ?? false,
    requirementsCurrentlyDue: account.requirements?.currently_due ?? [],
  };
}
