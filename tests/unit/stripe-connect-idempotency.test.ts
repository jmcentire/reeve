// GAP-F-007: the StripeConnectAdapter must thread a supplied
// idempotencyKey into Stripe's request options so a retried connected-
// account create returns the original account instead of billing for a
// second one. Pure unit test — no network. We swap the adapter's
// internal Stripe client for a spy that records the (params, options)
// pair it was called with.

import { describe, expect, it } from 'vitest';
import { StripeConnectAdapter } from '../../src/adapters/payments/stripe-connect.js';

interface AccountsCreateCall {
  readonly params: unknown;
  readonly options: unknown;
}

function spyAdapter(): { adapter: StripeConnectAdapter; calls: AccountsCreateCall[] } {
  const calls: AccountsCreateCall[] = [];
  const adapter = new StripeConnectAdapter({ secretKey: 'sk_test_dummy' });
  // Replace the private Stripe client with a minimal spy. The adapter
  // only touches client.accounts.create on this path.
  (adapter as unknown as { client: unknown }).client = {
    accounts: {
      create: async (params: unknown, options: unknown) => {
        calls.push({ params, options });
        return {
          id: 'acct_spy',
          email: 'x@y.example',
          charges_enabled: false,
          payouts_enabled: false,
          details_submitted: false,
          requirements: { currently_due: [] },
        };
      },
    },
  };
  return { adapter, calls };
}

describe('StripeConnectAdapter idempotency key (GAP-F-007)', () => {
  it('passes idempotencyKey as the Stripe request option when supplied', async () => {
    const { adapter, calls } = spyAdapter();
    await adapter.createConnectedAccount({
      email: 'op@example.com',
      idempotencyKey: 'provision:tenant-42',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.options).toEqual({ idempotencyKey: 'provision:tenant-42' });
  });

  it('omits the request options entirely when no idempotencyKey is supplied', async () => {
    const { adapter, calls } = spyAdapter();
    await adapter.createConnectedAccount({ email: 'op@example.com' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.options).toBeUndefined();
  });
});
