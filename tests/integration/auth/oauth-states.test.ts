// OAuth state token persistence: issuance, atomic single-use redemption,
// expiry, vendor scoping, operator scoping.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { issueOauthState, redeemOauthState } from '../../../src/persistence/oauth-states.js';
import { createOperator } from '../../../src/persistence/operators.js';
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

const uniqueEmail = (label = 'state') =>
  `${label}-${Math.random().toString(36).slice(2, 10)}@example.invalid`;

async function makeOperator() {
  const tenant = await createTestTenant();
  const operator = await createOperator(tenant.id, {
    email: uniqueEmail(),
    displayName: 'OAuth Test',
    status: 'active',
  });
  return { tenant, operator };
}

describe('oauth state issue + redeem', () => {
  it('issues a state and redeems it once', async () => {
    const { tenant, operator } = await makeOperator();
    const issued = await issueOauthState({
      tenantId: tenant.id,
      operatorId: operator.id,
      vendor: 'google',
      redirectUri: 'http://localhost:8080/auth/google/callback',
    });
    expect(issued.state).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const redeemed = mustBeDefined(
      await redeemOauthState({
        state: issued.state,
        expectedOperatorId: operator.id,
        expectedVendor: 'google',
      }),
    );
    expect(redeemed.tenantId).toBe(tenant.id);
    expect(redeemed.vendor).toBe('google');
    expect(redeemed.redirectUri).toBe('http://localhost:8080/auth/google/callback');
  });

  it('refuses to redeem the same state twice', async () => {
    const { tenant, operator } = await makeOperator();
    const issued = await issueOauthState({
      tenantId: tenant.id,
      operatorId: operator.id,
      vendor: 'google',
      redirectUri: 'http://localhost:8080/cb',
    });
    const first = await redeemOauthState({
      state: issued.state,
      expectedOperatorId: operator.id,
      expectedVendor: 'google',
    });
    const second = await redeemOauthState({
      state: issued.state,
      expectedOperatorId: operator.id,
      expectedVendor: 'google',
    });
    expect(first).not.toBeNull();
    expect(second).toBeNull();
  });

  it('rejects redemption with the wrong vendor', async () => {
    const { tenant, operator } = await makeOperator();
    const issued = await issueOauthState({
      tenantId: tenant.id,
      operatorId: operator.id,
      vendor: 'google',
      redirectUri: 'http://localhost:8080/cb',
    });
    const wrong = await redeemOauthState({
      state: issued.state,
      expectedOperatorId: operator.id,
      expectedVendor: 'intuit',
    });
    expect(wrong).toBeNull();
  });

  it('rejects redemption from a different operator', async () => {
    const { tenant, operator } = await makeOperator();
    // Second operator on the same tenant must NOT be 'owner' — the
    // operators_one_owner_per_tenant unique index enforces single-owner.
    const otherOperator = await createOperator(tenant.id, {
      email: uniqueEmail('other'),
      displayName: 'Other',
      status: 'active',
      role: 'journeyman',
    });
    const issued = await issueOauthState({
      tenantId: tenant.id,
      operatorId: operator.id,
      vendor: 'google',
      redirectUri: 'http://localhost:8080/cb',
    });
    const wrongOperator = await redeemOauthState({
      state: issued.state,
      expectedOperatorId: otherOperator.id,
      expectedVendor: 'google',
    });
    expect(wrongOperator).toBeNull();
  });

  it('rejects an expired state', async () => {
    const { tenant, operator } = await makeOperator();
    const issued = await issueOauthState({
      tenantId: tenant.id,
      operatorId: operator.id,
      vendor: 'google',
      redirectUri: 'http://localhost:8080/cb',
      ttlMs: 1, // already expired
    });
    await new Promise((r) => setTimeout(r, 50));
    const expired = await redeemOauthState({
      state: issued.state,
      expectedOperatorId: operator.id,
      expectedVendor: 'google',
    });
    expect(expired).toBeNull();
  });

  it('returns null for an unknown state', async () => {
    const { operator } = await makeOperator();
    const result = await redeemOauthState({
      state: 'X'.repeat(43),
      expectedOperatorId: operator.id,
      expectedVendor: 'google',
    });
    expect(result).toBeNull();
  });
});
