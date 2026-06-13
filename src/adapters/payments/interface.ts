// Payments adapter interface. v0 ships only Stripe Connect Express;
// other providers (Square, Helcim) might land in v1.5+ for tenants whose
// Stripe Connect KYC fails.
//
// Reeve never holds funds. The operator is merchant of record. The
// platform-side operations we need are:
//   - Create a connected account for a tenant (Express)
//   - Generate an onboarding link (Stripe-hosted KYC walkthrough)
//   - Retrieve the connected account's status (charges_enabled,
//     payouts_enabled, requirements outstanding)

export interface CreateConnectedAccountArgs {
  readonly email: string;
  readonly country?: string; // ISO-3166-1 alpha-2; defaults to 'US'
  // GAP-F-007: deterministic idempotency key derived from the source
  // operation id. Passed to Stripe as the `idempotencyKey` request
  // option so a retried account-create (crash before the local commit,
  // reconciler re-run) returns the same connected account rather than
  // creating — and billing for — a second one. Optional so callers that
  // do not need crash safety can omit it.
  readonly idempotencyKey?: string;
}

export interface ConnectedAccountSummary {
  readonly id: string; // acct_*
  readonly email: string | null;
  readonly chargesEnabled: boolean;
  readonly payoutsEnabled: boolean;
  readonly detailsSubmitted: boolean;
  readonly requirementsCurrentlyDue: readonly string[];
}

export interface OnboardingLink {
  readonly url: string;
  readonly expiresAt: Date;
}

export interface PaymentsConnect {
  createConnectedAccount(args: CreateConnectedAccountArgs): Promise<ConnectedAccountSummary>;
  retrieveAccount(connectedAccountId: string): Promise<ConnectedAccountSummary>;
  createOnboardingLink(args: {
    connectedAccountId: string;
    refreshUrl: string;
    returnUrl: string;
  }): Promise<OnboardingLink>;
}
