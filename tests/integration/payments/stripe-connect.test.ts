// Stripe Connect Express adapter, exercised against the live Stripe
// sandbox. Each test soft-skips if either:
//   1. STRIPE_REEVE_SECRET_KEY is unset (no sandbox credentials)
//   2. The sandbox account has not enabled Connect (one-time setup at
//      https://dashboard.stripe.com/connect)
// Both conditions are common for fresh dev machines; the build should
// not fail the integration suite for either.

import { describe, expect, it } from 'vitest';
import { StripeConnectAdapter } from '../../../src/adapters/payments/stripe-connect.js';
import { mustBeDefined } from '../../_helpers/assertions.js';

const SECRET = process.env.STRIPE_REEVE_SECRET_KEY;
const hasSandboxKey = Boolean(SECRET?.startsWith('sk_test_'));

const CONNECT_NOT_ENABLED_MSG = 'signed up for Connect';

function isConnectNotEnabled(err: unknown): boolean {
  return err instanceof Error && err.message.includes(CONNECT_NOT_ENABLED_MSG);
}

async function withConnectGate<T>(fn: () => Promise<T>): Promise<T | 'skipped'> {
  try {
    return await fn();
  } catch (err) {
    if (isConnectNotEnabled(err)) {
      console.warn(
        '[stripe-connect.test] Connect not enabled on sandbox; ' +
          'visit https://dashboard.stripe.com/connect to set up. Soft-skipping.',
      );
      return 'skipped';
    }
    throw err;
  }
}

describe('StripeConnectAdapter against sandbox', () => {
  if (!hasSandboxKey || !SECRET) {
    it.skip('skipped — STRIPE_REEVE_SECRET_KEY not set or not in sandbox mode', () => {});
    return;
  }
  const adapter = new StripeConnectAdapter({ secretKey: SECRET });

  let createdAccountId: string | undefined;

  it('creates a connected Express account', async () => {
    const result = await withConnectGate(async () =>
      adapter.createConnectedAccount({
        email: `reeve-test-${Math.random().toString(36).slice(2, 8)}@example.invalid`,
      }),
    );
    if (result === 'skipped') return;
    expect(result.id).toMatch(/^acct_/);
    expect(result.detailsSubmitted).toBe(false);
    expect(result.chargesEnabled).toBe(false);
    createdAccountId = result.id;
  });

  it('retrieves a connected account by id', async () => {
    if (!createdAccountId) {
      const created = await withConnectGate(async () =>
        adapter.createConnectedAccount({
          email: `reeve-test-${Math.random().toString(36).slice(2, 8)}@example.invalid`,
        }),
      );
      if (created === 'skipped') return;
      createdAccountId = created.id;
    }
    const accountId = mustBeDefined(createdAccountId, 'createdAccountId');
    const fetched = await withConnectGate(async () => adapter.retrieveAccount(accountId));
    if (fetched === 'skipped') return;
    expect(fetched.id).toBe(accountId);
    expect(fetched.requirementsCurrentlyDue.length).toBeGreaterThan(0);
  });

  it('generates an onboarding link with a future expiry', async () => {
    if (!createdAccountId) {
      const created = await withConnectGate(async () =>
        adapter.createConnectedAccount({
          email: `reeve-test-${Math.random().toString(36).slice(2, 8)}@example.invalid`,
        }),
      );
      if (created === 'skipped') return;
      createdAccountId = created.id;
    }
    const accountId = mustBeDefined(createdAccountId, 'createdAccountId');
    const link = await withConnectGate(async () =>
      adapter.createOnboardingLink({
        connectedAccountId: accountId,
        refreshUrl: 'http://localhost:8080/auth/stripe/refresh',
        returnUrl: 'http://localhost:8080/auth/stripe/return',
      }),
    );
    if (link === 'skipped') return;
    expect(link.url).toMatch(/^https:\/\/connect\.stripe\.com\//);
    expect(link.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });
});
