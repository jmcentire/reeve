// SaaS self-serve authority — proves the provisioning service REFUSES to
// let a self_serve actor activate (or otherwise platform-control) a tenant,
// against real Postgres. This is the structural guarantee behind "activation
// stays gated": even if a self-serve onboarding surface tried to call
// activateTenant, the service authorizes the actor BEFORE any write and
// throws LifecycleAuthorityError — no status row is mutated.
//
// Complements the e2e test (which proves there is no self-activation route
// and the tenant stays pending through onboarding) by hitting the authority
// boundary directly.

import { afterAll, describe, expect, it } from 'vitest';
import type { LifecycleActor } from '../../../src/domain/tenant-lifecycle.js';
import {
  LifecycleAuthorityError,
  activateTenant,
  archiveTenant,
  provisionTenant,
  selfServeActor,
  setBillingState,
  setProvisioningState,
  setSecurityState,
  suspendTenant,
} from '../../../src/jobs/provisioning-service.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { getTenantById } from '../../../src/persistence/tenants.js';
import {
  closeAllPools,
  registerTestHooks,
  trackTenantForCleanup,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

const SELF_SERVE: LifecycleActor = selfServeActor('signup:self-serve@example.invalid');
const PLATFORM: LifecycleActor = { kind: 'platform_admin', id: 'founder' };

describe('self_serve authority: pending-only, cannot self-activate', () => {
  it('a self_serve actor MAY create a tenant, born pending + unprovisioned', async () => {
    const tenant = await provisionTenant({ actor: SELF_SERVE, name: 'self-serve-create' });
    trackTenantForCleanup(tenant.id);
    expect(tenant.status).toBe('pending');
    expect(tenant.provisioningState).toBe('unprovisioned');
  });

  it('a self_serve actor (server-bound) MAY drive →provisioning but is REFUSED a direct →ready', async () => {
    const tenant = await provisionTenant({ actor: SELF_SERVE, name: 'self-serve-provision' });
    trackTenantForCleanup(tenant.id);
    // The web layer binds the self_serve actor to exactly the session's tenant.
    const bound = selfServeActor('signup:self-serve@example.invalid', tenant.id);

    // unprovisioned → provisioning is authorized for a bound self_serve + legal.
    const result = await setProvisioningState({
      actor: bound,
      tenantId: tenant.id,
      provisioningState: 'provisioning',
      reason: 'onboarding',
    });
    expect(result.tenant.provisioningState).toBe('provisioning');

    // But a DIRECT →ready is refused: ready is not self-grantable (it requires
    // platform authority or the evidence-bearing provisioning path). No write.
    await expect(
      setProvisioningState({ actor: bound, tenantId: tenant.id, provisioningState: 'ready' }),
    ).rejects.toBeInstanceOf(LifecycleAuthorityError);
    expect((await getTenantById(tenant.id))?.provisioningState).toBe('provisioning');

    // The tenant is still pending — driving provisioning does not promote.
    const reread = await getTenantById(tenant.id);
    expect(reread?.status).toBe('pending');
  });

  it('an UNBOUND self_serve actor is REFUSED a tenant-scoped provisioning op', async () => {
    const tenant = await provisionTenant({ actor: SELF_SERVE, name: 'self-serve-unbound' });
    trackTenantForCleanup(tenant.id);
    // SELF_SERVE carries no bound tenantId → tenant-scoped op refused (the
    // actor must be server-bound to exactly its own pending tenant).
    await expect(
      setProvisioningState({
        actor: SELF_SERVE,
        tenantId: tenant.id,
        provisioningState: 'provisioning',
      }),
    ).rejects.toBeInstanceOf(LifecycleAuthorityError);
    expect((await getTenantById(tenant.id))?.provisioningState).toBe('unprovisioned');
  });

  it('a self_serve actor CANNOT activate its own tenant — the service refuses and writes nothing', async () => {
    const tenant = await provisionTenant({ actor: SELF_SERVE, name: 'self-serve-activate' });
    trackTenantForCleanup(tenant.id);

    await expect(activateTenant({ actor: SELF_SERVE, tenantId: tenant.id })).rejects.toBeInstanceOf(
      LifecycleAuthorityError,
    );

    // No write happened: still pending.
    const reread = await getTenantById(tenant.id);
    expect(reread?.status).toBe('pending');
  });

  it('a self_serve actor CANNOT suspend / archive / set billing / set security', async () => {
    const tenant = await provisionTenant({ actor: SELF_SERVE, name: 'self-serve-platform-ops' });
    trackTenantForCleanup(tenant.id);
    const before = await getTenantById(tenant.id);

    await expect(suspendTenant({ actor: SELF_SERVE, tenantId: tenant.id })).rejects.toBeInstanceOf(
      LifecycleAuthorityError,
    );
    await expect(archiveTenant({ actor: SELF_SERVE, tenantId: tenant.id })).rejects.toBeInstanceOf(
      LifecycleAuthorityError,
    );
    await expect(
      setBillingState({ actor: SELF_SERVE, tenantId: tenant.id, billingState: 'past_due' }),
    ).rejects.toBeInstanceOf(LifecycleAuthorityError);
    await expect(
      setSecurityState({ actor: SELF_SERVE, tenantId: tenant.id, securityState: 'suspended' }),
    ).rejects.toBeInstanceOf(LifecycleAuthorityError);

    // Nothing was mutated: status, billing, and security are exactly as the
    // create path left them (the service authorizes BEFORE any write).
    const reread = await getTenantById(tenant.id);
    expect(reread?.status).toBe('pending');
    expect(reread?.billingState).toBe(before?.billingState);
    expect(reread?.securityState).toBe(before?.securityState);
  });

  it('only a platform_admin can activate the self-serve tenant (the gated promotion)', async () => {
    const tenant = await provisionTenant({ actor: SELF_SERVE, name: 'self-serve-then-admin' });
    trackTenantForCleanup(tenant.id);

    // The platform admin IS authorized; this is the gate the self-serve
    // actor is held behind.
    const activated = await activateTenant({
      actor: PLATFORM,
      tenantId: tenant.id,
      reason: 'manual activation after review',
    });
    expect(activated.tenant.status).toBe('active');
  });
});
