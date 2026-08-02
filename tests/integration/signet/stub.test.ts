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

  it('preflight denies an external action when the required credential is missing', async () => {
    const tenant = await createTestTenant();
    const signet = getSignet();
    // No google/oauth_access_token credential for this tenant.
    const result = await signet.preflight({
      tenantId: tenant.id,
      actionType: 'send_email_reply',
    });
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('missing capability');
    expect(result.reason).toContain('google/oauth_access_token');
  });

  it('preflight allows an external action once the required credential is present', async () => {
    const tenant = await createTestTenant();
    const signet = getSignet();
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_access_token',
      value: 'ya29.token',
    });
    const result = await signet.preflight({
      tenantId: tenant.id,
      actionType: 'send_email_reply',
    });
    expect(result.allowed).toBe(true);
  });

  it('preflight denies an SMS send until the Telnyx sender number is provisioned', async () => {
    const tenant = await createTestTenant();
    const signet = getSignet();
    const missing = await signet.preflight({
      tenantId: tenant.id,
      actionType: 'send_sms_reply',
    });
    expect(missing.allowed).toBe(false);
    expect(missing.reason).toContain('telnyx/sender_number');

    await signet.put({
      tenantId: tenant.id,
      vendor: 'telnyx',
      credentialKey: 'sender_number',
      value: '+14155550100',
    });
    const present = await signet.preflight({
      tenantId: tenant.id,
      actionType: 'send_sms_reply',
    });
    expect(present.allowed).toBe(true);
  });

  it('preflight allows an action with no external side effect without a vault read', async () => {
    const tenant = await createTestTenant();
    const signet = getSignet();
    for (const actionType of ['flag_for_human_review', 'set_tenant_policy', 'access_request']) {
      const result = await signet.preflight({ tenantId: tenant.id, actionType });
      expect(result.allowed).toBe(true);
    }
  });

  it('preflight allows the Reeve booking write while reporting its deferred HCP capability', async () => {
    const tenant = await createTestTenant();
    const result = await getSignet().preflight({
      tenantId: tenant.id,
      actionType: 'book_appointment',
    });
    expect(result).toMatchObject({
      allowed: true,
      capabilityClassification: 'deferred',
      requiredCapabilities: [],
      deferredActionType: 'sync_booking_to_fsm',
      deferredRequiredCapabilities: ['housecallpro/api_key'],
    });
  });

  it('preflight denies an expired, non-refreshable credential (Telnyx)', async () => {
    const tenant = await createTestTenant();
    const signet = getSignet();
    await signet.put({
      tenantId: tenant.id,
      vendor: 'telnyx',
      credentialKey: 'sender_number',
      value: '+14155550100',
      expiresAt: new Date(Date.now() - 60_000),
    });
    const result = await signet.preflight({
      tenantId: tenant.id,
      actionType: 'send_sms_reply',
    });
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('expired');
  });

  it('preflight allows an expired-but-refreshable OAuth token WHEN a refresh token is present', async () => {
    const tenant = await createTestTenant();
    const signet = getSignet();
    // Expired access token — the email send path refreshes it from the
    // stored refresh token, so its presence still satisfies the gate AS
    // LONG AS the refresh token is also there (GAP-F-001 follow-up #2).
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_access_token',
      value: 'ya29.stale',
      expiresAt: new Date(Date.now() - 60_000),
    });
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_refresh_token',
      value: 'rt.fresh',
    });
    const result = await signet.preflight({
      tenantId: tenant.id,
      actionType: 'send_email_reply',
    });
    expect(result.allowed).toBe(true);
  });

  it('preflight DENIES an expired OAuth token when NO refresh token is present', async () => {
    // GAP-F-001 follow-up #2: an expired access token with no
    // oauth_refresh_token cannot be refreshed (ensureFreshAccessToken
    // would throw MissingCredentialError). Allowing it would just defer
    // the failure to the adapter, so the gate must DENY it here.
    const tenant = await createTestTenant();
    const signet = getSignet();
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_access_token',
      value: 'ya29.stale',
      expiresAt: new Date(Date.now() - 60_000),
    });
    // No oauth_refresh_token for this tenant.
    const result = await signet.preflight({
      tenantId: tenant.id,
      actionType: 'send_email_reply',
    });
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('expired');
    expect(result.reason).toContain('oauth_refresh_token');
  });

  it('preflight allows a present, UNEXPIRED OAuth token without a refresh token', async () => {
    // The refresh-token requirement applies ONLY to the expired case.
    // A present + unexpired access token is usable as-is.
    const tenant = await createTestTenant();
    const signet = getSignet();
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_access_token',
      value: 'ya29.fresh',
      expiresAt: new Date(Date.now() + 60 * 60_000),
    });
    const result = await signet.preflight({
      tenantId: tenant.id,
      actionType: 'send_email_reply',
    });
    expect(result.allowed).toBe(true);
  });

  it('DENY-BY-DEFAULT: preflight denies an unclassified action type (fail closed)', async () => {
    // An action type this build does not classify must NOT ship
    // ungoverned. preflight returns allowed:false with a reason naming
    // the unrecognized type (GAP-F-001 follow-up #1).
    const tenant = await createTestTenant();
    const signet = getSignet();
    const result = await signet.preflight({
      tenantId: tenant.id,
      actionType: 'totally_unknown_action',
    });
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('unclassified action type');
    expect(result.reason).toContain('totally_unknown_action');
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

describe('SignetStub preflight — OAuth refresh-window parity (bcee77cdbd03)', () => {
  // The preflight must use the SAME refresh window as ensureFreshAccessToken: a
  // near-expiry refreshable access token with NO refresh token cannot be
  // refreshed at dispatch, so it must be DENIED at preflight (fail-closed)
  // rather than pass here and fail at the adapter.
  const near = () => new Date(Date.now() + 2 * 60 * 1000); // 2 min: inside the 5-min window
  const far = () => new Date(Date.now() + 60 * 60 * 1000); // 1 hour: comfortably valid

  it('DENIES a near-expiry access token with NO refresh token (parity with ensureFreshAccessToken)', async () => {
    const tenant = await createTestTenant();
    const signet = getSignet();
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_access_token',
      value: 'ya29.x',
      expiresAt: near(),
    });
    const r = await signet.preflight({ tenantId: tenant.id, actionType: 'send_email_reply' });
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/within the refresh window/);
  });

  it('ALLOWS a near-expiry access token when the refresh token IS present (it will refresh)', async () => {
    const tenant = await createTestTenant();
    const signet = getSignet();
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_access_token',
      value: 'ya29.x',
      expiresAt: near(),
    });
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_refresh_token',
      value: '1//refresh',
    });
    const r = await signet.preflight({ tenantId: tenant.id, actionType: 'send_email_reply' });
    expect(r.allowed).toBe(true);
  });

  it('ALLOWS a comfortably-valid access token even with no refresh token (outside the window)', async () => {
    const tenant = await createTestTenant();
    const signet = getSignet();
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_access_token',
      value: 'ya29.x',
      expiresAt: far(),
    });
    const r = await signet.preflight({ tenantId: tenant.id, actionType: 'send_email_reply' });
    expect(r.allowed).toBe(true);
  });

  it('still DENIES an already-expired access token with no refresh token', async () => {
    const tenant = await createTestTenant();
    const signet = getSignet();
    await signet.put({
      tenantId: tenant.id,
      vendor: 'google',
      credentialKey: 'oauth_access_token',
      value: 'ya29.x',
      expiresAt: new Date(Date.now() - 1000),
    });
    const r = await signet.preflight({ tenantId: tenant.id, actionType: 'send_email_reply' });
    expect(r.allowed).toBe(false);
  });
});
