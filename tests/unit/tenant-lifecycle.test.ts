// Unit tests for the SaaS provisioning core domain logic. Pure functions
// over the four lifecycle dimensions — no I/O, no DB.

import { describe, expect, it } from 'vitest';
import {
  IllegalLifecycleTransitionError,
  type LifecycleActor,
  type LifecycleOperation,
  assertLegalStatusTransition,
  authorizeLifecycleOperation,
  effectiveExternalAuthority,
  isLegalBillingTransition,
  isLegalProvisioningTransition,
  isLegalSecurityTransition,
  isLegalStatusTransition,
  parseBillingState,
  parseProvisioningState,
  parseSecurityState,
} from '../../src/domain/tenant-lifecycle.js';
import type {
  BillingState,
  ProvisioningState,
  SecurityState,
  TenantStatus,
} from '../../src/domain/types.js';

describe('tenant lifecycle — legal transition graphs', () => {
  it('status: pending → active, active ↔ suspended, any → archived', () => {
    expect(isLegalStatusTransition('pending', 'active')).toBe(true);
    expect(isLegalStatusTransition('active', 'suspended')).toBe(true);
    expect(isLegalStatusTransition('suspended', 'active')).toBe(true);
    expect(isLegalStatusTransition('pending', 'archived')).toBe(true);
    expect(isLegalStatusTransition('active', 'archived')).toBe(true);
    expect(isLegalStatusTransition('suspended', 'archived')).toBe(true);
  });

  it('status: illegal transitions are rejected', () => {
    // Can't go straight from pending to suspended.
    expect(isLegalStatusTransition('pending', 'suspended')).toBe(false);
    // archived is terminal.
    expect(isLegalStatusTransition('archived', 'active')).toBe(false);
    expect(isLegalStatusTransition('archived', 'pending')).toBe(false);
  });

  it('status: self-transition is legal (idempotent)', () => {
    const all: TenantStatus[] = ['pending', 'active', 'suspended', 'archived'];
    for (const s of all) expect(isLegalStatusTransition(s, s)).toBe(true);
  });

  it('assertLegalStatusTransition throws a typed error on an illegal edge', () => {
    expect(() => assertLegalStatusTransition('archived', 'active')).toThrow(
      IllegalLifecycleTransitionError,
    );
    try {
      assertLegalStatusTransition('pending', 'suspended');
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(IllegalLifecycleTransitionError);
      expect((err as IllegalLifecycleTransitionError).dimension).toBe('status');
      expect((err as IllegalLifecycleTransitionError).from).toBe('pending');
      expect((err as IllegalLifecycleTransitionError).to).toBe('suspended');
    }
  });

  it('provisioning_state: legal flow unprovisioned → provisioning → ready/failed', () => {
    expect(isLegalProvisioningTransition('unprovisioned', 'provisioning')).toBe(true);
    expect(isLegalProvisioningTransition('provisioning', 'ready')).toBe(true);
    expect(isLegalProvisioningTransition('provisioning', 'failed')).toBe(true);
    expect(isLegalProvisioningTransition('failed', 'provisioning')).toBe(true);
    expect(isLegalProvisioningTransition('ready', 'provisioning')).toBe(true);
    // Can't jump straight from unprovisioned to ready.
    expect(isLegalProvisioningTransition('unprovisioned', 'ready')).toBe(false);
  });

  it('security_state: suspended can only clear to healthy', () => {
    expect(isLegalSecurityTransition('healthy', 'keys_missing')).toBe(true);
    expect(isLegalSecurityTransition('keys_missing', 'healthy')).toBe(true);
    expect(isLegalSecurityTransition('healthy', 'suspended')).toBe(true);
    expect(isLegalSecurityTransition('suspended', 'healthy')).toBe(true);
    // suspended → keys_missing is not a valid clear path.
    expect(isLegalSecurityTransition('suspended', 'keys_missing')).toBe(false);
  });

  it('billing_state: stub graph permits any value change (real slice tightens)', () => {
    expect(isLegalBillingTransition('none', 'trialing')).toBe(true);
    expect(isLegalBillingTransition('trialing', 'active')).toBe(true);
    expect(isLegalBillingTransition('active', 'past_due')).toBe(true);
    expect(isLegalBillingTransition('past_due', 'active')).toBe(true);
    expect(isLegalBillingTransition('canceled', 'active')).toBe(true);
  });
});

describe('tenant lifecycle — parse helpers fail closed', () => {
  it('returns null for unknown values', () => {
    expect(parseProvisioningState('ready')).toBe('ready');
    expect(parseProvisioningState('bogus')).toBeNull();
    expect(parseBillingState('trialing')).toBe('trialing');
    expect(parseBillingState('paid')).toBeNull();
    expect(parseSecurityState('healthy')).toBe('healthy');
    expect(parseSecurityState('ok')).toBeNull();
  });
});

describe('tenant lifecycle — actor authority model', () => {
  const admin: LifecycleActor = { kind: 'platform_admin', id: 'founder' };
  const owner: LifecycleActor = { kind: 'tenant_owner', id: 'op-1', tenantId: 'tenant-A' };
  // Bound to its tenant (the web layer derives the bound id from the session).
  const selfServe: LifecycleActor = { kind: 'self_serve', id: 'session-xyz', tenantId: 'tenant-A' };

  const PLATFORM_ONLY: LifecycleOperation[] = [
    'activate_tenant',
    'suspend_tenant',
    'resume_tenant',
    'archive_tenant',
    'set_billing_state',
    'set_security_state',
  ];

  it('platform_admin may do anything to any tenant', () => {
    for (const op of [
      'create_tenant',
      ...PLATFORM_ONLY,
      'set_provisioning_state',
      'configure_tenant',
    ] as LifecycleOperation[]) {
      expect(
        authorizeLifecycleOperation({ actor: admin, operation: op, targetTenantId: 'tenant-A' })
          .allowed,
      ).toBe(true);
    }
  });

  it('self_serve may create a pending tenant and drive its own onboarding ONLY', () => {
    expect(
      authorizeLifecycleOperation({ actor: selfServe, operation: 'create_tenant' }).allowed,
    ).toBe(true);
    expect(
      authorizeLifecycleOperation({
        actor: selfServe,
        operation: 'configure_tenant',
        targetTenantId: 'tenant-A',
      }).allowed,
    ).toBe(true);
    expect(
      authorizeLifecycleOperation({
        actor: selfServe,
        operation: 'set_provisioning_state',
        targetTenantId: 'tenant-A',
      }).allowed,
    ).toBe(true);
  });

  it('self_serve CANNOT self-activate (the gated promotion is forbidden)', () => {
    const decision = authorizeLifecycleOperation({
      actor: selfServe,
      operation: 'activate_tenant',
      targetTenantId: 'tenant-A',
    });
    expect(decision.allowed).toBe(false);
    // The denial is intercepted by the platform-admin-only guard (activation
    // is the gated promotion); the point is that self_serve cannot activate.
    expect(decision.reason).toMatch(/platform-admin authority required|self-activation/);
  });

  it('self_serve cannot suspend/archive/set billing/security', () => {
    for (const op of PLATFORM_ONLY) {
      expect(
        authorizeLifecycleOperation({
          actor: selfServe,
          operation: op,
          targetTenantId: 'tenant-A',
        }).allowed,
      ).toBe(false);
    }
  });

  it("provisioning_state='ready' is not self-grantable by tenant-side actors", () => {
    // self_serve + tenant_owner may DRIVE provisioning, but a direct →ready is
    // refused: ready is an authority grant (it lets a tenant contribute to
    // effective_external_authority), reachable only via platform/service.
    for (const actor of [selfServe, owner]) {
      const denied = authorizeLifecycleOperation({
        actor,
        operation: 'set_provisioning_state',
        targetTenantId: 'tenant-A',
        desiredProvisioningState: 'ready',
      });
      expect(denied.allowed).toBe(false);
      expect(denied.reason).toMatch(/ready requires platform authority/);
      // ...but the SAME actor MAY drive →provisioning on its own tenant.
      expect(
        authorizeLifecycleOperation({
          actor,
          operation: 'set_provisioning_state',
          targetTenantId: 'tenant-A',
          desiredProvisioningState: 'provisioning',
        }).allowed,
      ).toBe(true);
    }
    // platform_admin retains a break-glass →ready override.
    expect(
      authorizeLifecycleOperation({
        actor: admin,
        operation: 'set_provisioning_state',
        targetTenantId: 'tenant-A',
        desiredProvisioningState: 'ready',
      }).allowed,
    ).toBe(true);
  });

  it('self_serve must be server-bound to its own tenant for tenant-scoped ops', () => {
    const unbound: LifecycleActor = { kind: 'self_serve', id: 'sess-unbound' };
    // Unbound → tenant-scoped ops refused (no server-bound tenantId).
    for (const op of ['set_provisioning_state', 'configure_tenant'] as LifecycleOperation[]) {
      expect(
        authorizeLifecycleOperation({ actor: unbound, operation: op, targetTenantId: 'tenant-A' })
          .allowed,
      ).toBe(false);
    }
    // Bound to tenant-A but TARGETING tenant-B → refused.
    expect(
      authorizeLifecycleOperation({
        actor: selfServe,
        operation: 'configure_tenant',
        targetTenantId: 'tenant-B',
      }).allowed,
    ).toBe(false);
    // create_tenant needs no binding (there is no tenant yet).
    expect(
      authorizeLifecycleOperation({ actor: unbound, operation: 'create_tenant' }).allowed,
    ).toBe(true);
  });

  it('tenant_owner is scoped to their OWN tenant for configure/provisioning', () => {
    expect(
      authorizeLifecycleOperation({
        actor: owner,
        operation: 'configure_tenant',
        targetTenantId: 'tenant-A',
      }).allowed,
    ).toBe(true);
    expect(
      authorizeLifecycleOperation({
        actor: owner,
        operation: 'set_provisioning_state',
        targetTenantId: 'tenant-A',
      }).allowed,
    ).toBe(true);
    // Cannot touch a DIFFERENT tenant.
    expect(
      authorizeLifecycleOperation({
        actor: owner,
        operation: 'configure_tenant',
        targetTenantId: 'tenant-B',
      }).allowed,
    ).toBe(false);
  });

  it('tenant_owner CANNOT activate/suspend/archive even their own tenant', () => {
    for (const op of [
      'activate_tenant',
      'suspend_tenant',
      'archive_tenant',
    ] as LifecycleOperation[]) {
      expect(
        authorizeLifecycleOperation({ actor: owner, operation: op, targetTenantId: 'tenant-A' })
          .allowed,
      ).toBe(false);
    }
  });

  it('tenant_owner cannot create a new tenant', () => {
    expect(authorizeLifecycleOperation({ actor: owner, operation: 'create_tenant' }).allowed).toBe(
      false,
    );
  });
});

describe('tenant lifecycle — effective_external_authority composition', () => {
  const ready = {
    status: 'active' as TenantStatus,
    provisioningState: 'ready' as ProvisioningState,
    billingState: 'active' as BillingState,
    securityState: 'healthy' as SecurityState,
  };
  const systemOk = { externalMutationAllowed: true, mode: 'safe', stale: false };

  it('ALLOWS when every dimension is nominal and the system is safe', () => {
    expect(effectiveExternalAuthority({ tenant: ready, system: systemOk }).allowed).toBe(true);
  });

  it('DENIES status_not_active for a non-active tenant', () => {
    for (const status of ['pending', 'suspended', 'archived'] as TenantStatus[]) {
      const d = effectiveExternalAuthority({
        tenant: { ...ready, status },
        system: systemOk,
      });
      expect(d.allowed).toBe(false);
      expect(d.reason).toBe('status_not_active');
    }
  });

  it('DENIES not_provisioned when provisioning_state != ready', () => {
    for (const ps of ['unprovisioned', 'provisioning', 'failed'] as ProvisioningState[]) {
      const d = effectiveExternalAuthority({
        tenant: { ...ready, provisioningState: ps },
        system: systemOk,
      });
      expect(d.allowed).toBe(false);
      expect(d.reason).toBe('not_provisioned');
    }
  });

  it('DENIES billing_blocked for none/past_due/canceled; ALLOWS trialing/active', () => {
    for (const bs of ['none', 'past_due', 'canceled'] as BillingState[]) {
      const d = effectiveExternalAuthority({
        tenant: { ...ready, billingState: bs },
        system: systemOk,
      });
      expect(d.allowed).toBe(false);
      expect(d.reason).toBe('billing_blocked');
    }
    for (const bs of ['trialing', 'active'] as BillingState[]) {
      expect(
        effectiveExternalAuthority({ tenant: { ...ready, billingState: bs }, system: systemOk })
          .allowed,
      ).toBe(true);
    }
  });

  it('DENIES security_unhealthy when keys_missing or suspended', () => {
    for (const ss of ['keys_missing', 'suspended'] as SecurityState[]) {
      const d = effectiveExternalAuthority({
        tenant: { ...ready, securityState: ss },
        system: systemOk,
      });
      expect(d.allowed).toBe(false);
      expect(d.reason).toBe('security_unhealthy');
    }
  });

  it('DENIES system_degraded when the per-system F-008 gate forbids mutation', () => {
    const d = effectiveExternalAuthority({
      tenant: ready,
      system: { externalMutationAllowed: false, mode: 'emergency-readonly', stale: false },
    });
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('system_degraded');
  });

  it('reports the TENANT-intrinsic reason first even while the system is degraded', () => {
    // A suspended tenant in a degraded system reports status_not_active (the
    // tenant-specific problem), not system_degraded — order is deliberate.
    const d = effectiveExternalAuthority({
      tenant: { ...ready, status: 'suspended' },
      system: { externalMutationAllowed: false, mode: 'manual-only', stale: false },
    });
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('status_not_active');
  });
});
