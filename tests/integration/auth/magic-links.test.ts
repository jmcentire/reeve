// Magic-link issuance and redemption invariants.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { issueMagicLink, redeemMagicLink } from '../../../src/persistence/magic-links.js';
import { closeAllPools } from '../_helpers/db-test-fixtures.js';

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

const uniqueEmail = (label = 'test') =>
  `${label}-${Math.random().toString(36).slice(2, 10)}@example.invalid`;

describe('magic link issuance', () => {
  it('issues a token that can be redeemed', async () => {
    const { token } = await issueMagicLink({
      email: uniqueEmail(),
      purpose: 'login',
    });
    const redeemed = await redeemMagicLink(token);
    expect(redeemed).not.toBeNull();
    expect(redeemed?.purpose).toBe('login');
    expect(redeemed?.redeemedAt).not.toBeNull();
  });

  it('issued tokens are unique across calls', async () => {
    const { token: a } = await issueMagicLink({ email: uniqueEmail(), purpose: 'login' });
    const { token: b } = await issueMagicLink({ email: uniqueEmail(), purpose: 'login' });
    expect(a).not.toBe(b);
  });

  it('preserves the signup payload on redemption', async () => {
    const payload = { displayName: 'Bob Smith', timezone: 'America/Chicago' };
    const { token } = await issueMagicLink({
      email: uniqueEmail(),
      purpose: 'signup',
      pendingSignupPayload: payload,
    });
    const redeemed = await redeemMagicLink(token);
    expect(redeemed?.pendingSignupPayload).toEqual(payload);
  });
});

describe('magic link redemption', () => {
  it('returns null for an unknown token', async () => {
    const fake = 'X'.repeat(43);
    expect(await redeemMagicLink(fake)).toBeNull();
  });

  it('refuses to redeem the same token twice', async () => {
    const { token } = await issueMagicLink({ email: uniqueEmail(), purpose: 'login' });
    const first = await redeemMagicLink(token);
    expect(first).not.toBeNull();
    const second = await redeemMagicLink(token);
    expect(second).toBeNull();
  });

  it('refuses to redeem an expired token', async () => {
    const { token } = await issueMagicLink({
      email: uniqueEmail(),
      purpose: 'login',
      ttlMs: 1, // 1ms — already expired by the time we redeem
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(await redeemMagicLink(token)).toBeNull();
  });

  it('under concurrent redemption, exactly one wins', async () => {
    const { token } = await issueMagicLink({ email: uniqueEmail(), purpose: 'login' });
    const results = await Promise.all([
      redeemMagicLink(token),
      redeemMagicLink(token),
      redeemMagicLink(token),
    ]);
    const successes = results.filter((r) => r !== null);
    const nulls = results.filter((r) => r === null);
    expect(successes).toHaveLength(1);
    expect(nulls).toHaveLength(2);
  });
});
