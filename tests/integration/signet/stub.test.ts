// Signet stub: AES-256-GCM round-trip, tamper detection, tenant
// isolation via RLS, idempotent upsert, expiry passthrough.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { decryptValue, encryptValue, getSignet } from '../../../src/signet/stub.js';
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

describe('AES-256-GCM primitive', () => {
  it('round-trips an arbitrary value', () => {
    const enc = encryptValue('hello sandbox');
    expect(enc.iv.length).toBe(12);
    expect(enc.authTag.length).toBe(16);
    expect(decryptValue(enc)).toBe('hello sandbox');
  });

  it('produces different ciphertext for the same plaintext (random IV)', () => {
    const a = encryptValue('same');
    const b = encryptValue('same');
    expect(a.ciphertext.equals(b.ciphertext)).toBe(false);
    expect(a.iv.equals(b.iv)).toBe(false);
  });

  it('rejects ciphertext with tampered auth tag', () => {
    const enc = encryptValue('private');
    const tampered = { ...enc, authTag: Buffer.from(enc.authTag).fill(0) };
    expect(() => decryptValue(tampered)).toThrow();
  });

  it('rejects ciphertext with mutated bytes', () => {
    const enc = encryptValue('private');
    const ciphertext = Buffer.from(enc.ciphertext);
    ciphertext[0] = (ciphertext[0] ?? 0) ^ 0xff;
    expect(() => decryptValue({ ...enc, ciphertext })).toThrow();
  });
});

describe('SignetStub end-to-end', () => {
  it('put then get returns the stored value', async () => {
    const tenant = await createTestTenant();
    const signet = getSignet();
    await signet.put({
      tenantId: tenant.id,
      vendor: 'stripe',
      credentialKey: 'connected_account_id',
      value: 'acct_test_abc123',
    });
    const got = mustBeDefined(await signet.get(tenant.id, 'stripe', 'connected_account_id'));
    expect(got.value).toBe('acct_test_abc123');
    expect(got.tenantId).toBe(tenant.id);
    expect(got.vendor).toBe('stripe');
  });

  it('returns null for a missing credential', async () => {
    const tenant = await createTestTenant();
    const signet = getSignet();
    expect(await signet.get(tenant.id, 'stripe', 'never_set')).toBeNull();
  });

  it('upserts on duplicate (tenant, vendor, key)', async () => {
    const tenant = await createTestTenant();
    const signet = getSignet();
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_access_token',
      value: 'token_v1',
    });
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_access_token',
      value: 'token_v2',
    });
    const got = mustBeDefined(await signet.get(tenant.id, 'google', 'oauth_access_token'));
    expect(got.value).toBe('token_v2');
    const all = await signet.list(tenant.id, 'google');
    expect(all).toHaveLength(1);
  });

  it('preserves expires_at', async () => {
    const tenant = await createTestTenant();
    const signet = getSignet();
    const expiresAt = new Date('2027-01-01T00:00:00.000Z');
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_access_token',
      value: 'token',
      expiresAt,
    });
    const got = mustBeDefined(await signet.get(tenant.id, 'google', 'oauth_access_token'));
    expect(got.expiresAt?.toISOString()).toBe(expiresAt.toISOString());
  });

  it('delete removes the credential', async () => {
    const tenant = await createTestTenant();
    const signet = getSignet();
    await signet.put({
      tenantId: tenant.id,
      vendor: 'plivo',
      credentialKey: 'subaccount_auth_token',
      value: 'plivo_token',
    });
    expect(await signet.get(tenant.id, 'plivo', 'subaccount_auth_token')).not.toBeNull();
    await signet.delete(tenant.id, 'plivo', 'subaccount_auth_token');
    expect(await signet.get(tenant.id, 'plivo', 'subaccount_auth_token')).toBeNull();
  });

  it('list filters by vendor when provided', async () => {
    const tenant = await createTestTenant();
    const signet = getSignet();
    await signet.put({ tenantId: tenant.id, vendor: 'stripe', credentialKey: 'k1', value: 'v1' });
    await signet.put({ tenantId: tenant.id, vendor: 'stripe', credentialKey: 'k2', value: 'v2' });
    await signet.put({ tenantId: tenant.id, vendor: 'google', credentialKey: 'k1', value: 'v3' });
    const stripeAll = await signet.list(tenant.id, 'stripe');
    expect(stripeAll).toHaveLength(2);
    expect(new Set(stripeAll.map((c) => c.value))).toEqual(new Set(['v1', 'v2']));
    const googleAll = await signet.list(tenant.id, 'google');
    expect(googleAll).toHaveLength(1);
    const all = await signet.list(tenant.id);
    expect(all).toHaveLength(3);
  });

  it('credentials in tenant A are invisible to tenant B (RLS)', async () => {
    const tenantA = await createTestTenant('A');
    const tenantB = await createTestTenant('B');
    const signet = getSignet();
    await signet.put({
      tenantId: tenantA.id,
      vendor: 'stripe',
      credentialKey: 'connected_account_id',
      value: 'acct_A',
    });
    await signet.put({
      tenantId: tenantB.id,
      vendor: 'stripe',
      credentialKey: 'connected_account_id',
      value: 'acct_B',
    });
    expect(
      mustBeDefined(await signet.get(tenantA.id, 'stripe', 'connected_account_id')).value,
    ).toBe('acct_A');
    expect(
      mustBeDefined(await signet.get(tenantB.id, 'stripe', 'connected_account_id')).value,
    ).toBe('acct_B');
    expect(await signet.list(tenantA.id)).toHaveLength(1);
    expect(await signet.list(tenantB.id)).toHaveLength(1);
  });
});
