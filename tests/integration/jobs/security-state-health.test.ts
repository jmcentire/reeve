// Honest security_state — integration. Real Postgres + the real SignetStub.
// Proves security_state is DERIVED from observed credential presence (not an
// asserted stub) and that it gates effective_external_authority: a revoked send
// credential drives keys_missing and DENIES external authority; restoring it
// returns to healthy + allowed; a manual 'suspended' is preserved.

import { afterAll, describe, expect, it } from 'vitest';
import type { LifecycleActor } from '../../../src/domain/tenant-lifecycle.js';
import {
  reconcileAllActiveTenantsSecurityState,
  reconcileTenantSecurityState,
} from '../../../src/jobs/credential-health.js';
import {
  effectiveExternalAuthorityForTenant,
  setSecurityState,
} from '../../../src/jobs/provisioning-service.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { getTenantById } from '../../../src/persistence/tenants.js';
import { getSignet } from '../../../src/signet/stub.js';
import {
  closeAllPools,
  createTestTenant,
  provisionSendCapabilities,
  registerTestHooks,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

const admin: LifecycleActor = { kind: 'platform_admin', id: 'founder' };

describe('credential-health: honest security_state derivation', () => {
  it('a fully-credentialed tenant reconciles to healthy and is authorized', async () => {
    const tenant = await createTestTenant();
    await provisionSendCapabilities(tenant.id);
    const r = await reconcileTenantSecurityState({ tenantId: tenant.id });
    expect(r.derived).toBe('healthy');
    expect(r.securityState).toBe('healthy');
    expect((await getTenantById(tenant.id))?.securityState).toBe('healthy');
    expect((await effectiveExternalAuthorityForTenant(tenant.id)).allowed).toBe(true);
  });

  it('a REVOKED sender_number drives keys_missing and DENIES external authority', async () => {
    const tenant = await createTestTenant();
    await provisionSendCapabilities(tenant.id);
    await reconcileTenantSecurityState({ tenantId: tenant.id });

    await getSignet().delete(tenant.id, 'telnyx', 'sender_number');
    const r = await reconcileTenantSecurityState({ tenantId: tenant.id });
    expect(r.derived).toBe('keys_missing');
    expect(
      r.missing.some((m) => m.vendor === 'telnyx' && m.credentialKey === 'sender_number'),
    ).toBe(true);
    expect((await getTenantById(tenant.id))?.securityState).toBe('keys_missing');

    const auth = await effectiveExternalAuthorityForTenant(tenant.id);
    expect(auth.allowed).toBe(false);
    expect(auth.reason).toBe('security_unhealthy');
  });

  it('a REVOKED OAuth access token drives keys_missing', async () => {
    const tenant = await createTestTenant();
    await provisionSendCapabilities(tenant.id);
    await getSignet().delete(tenant.id, 'google', 'oauth_access_token');
    const r = await reconcileTenantSecurityState({ tenantId: tenant.id });
    expect(r.derived).toBe('keys_missing');
    expect((await getTenantById(tenant.id))?.securityState).toBe('keys_missing');
  });

  it('restoring the credential reconciles back to healthy + authorized', async () => {
    const tenant = await createTestTenant();
    await provisionSendCapabilities(tenant.id);
    await getSignet().delete(tenant.id, 'telnyx', 'sender_number');
    expect((await reconcileTenantSecurityState({ tenantId: tenant.id })).derived).toBe(
      'keys_missing',
    );

    await provisionSendCapabilities(tenant.id); // re-add the send credentials
    const r = await reconcileTenantSecurityState({ tenantId: tenant.id });
    expect(r.derived).toBe('healthy');
    expect((await getTenantById(tenant.id))?.securityState).toBe('healthy');
    expect((await effectiveExternalAuthorityForTenant(tenant.id)).allowed).toBe(true);
  });

  it('PRESERVES a manual suspended state (verifier never auto-clears a security incident)', async () => {
    const tenant = await createTestTenant();
    await provisionSendCapabilities(tenant.id); // creds present -> would derive healthy
    await setSecurityState({ actor: admin, tenantId: tenant.id, securityState: 'suspended' });

    const r = await reconcileTenantSecurityState({ tenantId: tenant.id });
    expect(r.preservedSuspended).toBe(true);
    expect(r.changed).toBe(false);
    expect((await getTenantById(tenant.id))?.securityState).toBe('suspended');
  });

  it('reconcileAllActiveTenantsSecurityState reconciles the batch', async () => {
    const healthy = await createTestTenant();
    await provisionSendCapabilities(healthy.id);
    const unhealthy = await createTestTenant(); // no creds -> keys_missing

    const res = await reconcileAllActiveTenantsSecurityState();
    expect(res.reconciled).toBeGreaterThanOrEqual(2);
    expect(res.failed).toBe(0);
    expect((await getTenantById(healthy.id))?.securityState).toBe('healthy');
    expect((await getTenantById(unhealthy.id))?.securityState).toBe('keys_missing');
  });
});
