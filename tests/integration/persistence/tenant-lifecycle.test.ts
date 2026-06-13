// SaaS provisioning core — persistence + service integration tests against a
// real Postgres. Covers: idempotent + audited lifecycle transitions (legal
// succeed, illegal rejected, idempotent re-apply), the provisioning-service
// authority model (self-serve cannot activate; platform-admin can; tenant-owner
// scoped to own), provisionTenant idempotency (build on F-007), and
// effective_external_authority composition.

import { afterAll, describe, expect, it } from 'vitest';
import {
  IllegalLifecycleTransitionError,
  type LifecycleActor,
} from '../../../src/domain/tenant-lifecycle.js';
import type { TenantId } from '../../../src/domain/types.js';
import {
  ProvisioningInFlightError,
  type TelnyxProvisioningClient,
} from '../../../src/jobs/provision-tenant.js';
import {
  LifecycleAuthorityError,
  activateTenant,
  archiveTenant,
  effectiveExternalAuthorityForTenant,
  provisionTenant,
  provisionTenantNumberForLifecycle,
  resumeTenant,
  setBillingState,
  setProvisioningState,
  setSecurityState,
  suspendTenant,
} from '../../../src/jobs/provisioning-service.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { listEvents } from '../../../src/persistence/events.js';
import { transitionStatus } from '../../../src/persistence/tenant-lifecycle.js';
import { getTenantById } from '../../../src/persistence/tenants.js';
import { getSignet } from '../../../src/signet/stub.js';
import { mustBeDefined } from '../../_helpers/assertions.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
  trackTenantForCleanup,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

const admin: LifecycleActor = { kind: 'platform_admin', id: 'founder' };
const selfServe: LifecycleActor = { kind: 'self_serve', id: 'session-1' };

// Service-created tenants are not born via createTestTenant, so register them
// for cleanup explicitly (see trackTenantForCleanup).
async function newTenantViaService(
  actor: LifecycleActor,
  name: string,
): Promise<import('../../../src/domain/types.js').Tenant> {
  const tenant = await provisionTenant({ actor, name });
  trackTenantForCleanup(tenant.id);
  return tenant;
}

// Reusable fake Telnyx provisioning client (mirrors provision-tenant.test.ts).
class FakeTelnyxProvisioningClient implements TelnyxProvisioningClient {
  readonly orderCalls: { phoneNumber: string }[] = [];
  readonly assignedByProfile = new Map<string, { phoneNumber: string; phoneNumberId: string }>();
  candidateNumber: string | null = '+15555550123';
  private profiles = new Map<string, string>();
  private apps = new Map<string, string>();
  async findOrCreateMessagingProfile(args: { name: string }): Promise<string> {
    const e = this.profiles.get(args.name);
    if (e) return e;
    const id = `mp_${this.profiles.size + 1}`;
    this.profiles.set(args.name, id);
    return id;
  }
  async findOrCreateCallControlApplication(args: { name: string }): Promise<string> {
    const e = this.apps.get(args.name);
    if (e) return e;
    const id = `cc_${this.apps.size + 1}`;
    this.apps.set(args.name, id);
    return id;
  }
  async searchAvailableNumber(): Promise<string | null> {
    return this.candidateNumber;
  }
  async findAssignedNumber(args: {
    messagingProfileId: string;
  }): Promise<{ phoneNumber: string; phoneNumberId: string } | null> {
    return this.assignedByProfile.get(args.messagingProfileId) ?? null;
  }
  async findOwnedNumberByPhoneNumber(): Promise<{
    phoneNumber: string;
    phoneNumberId: string;
  } | null> {
    return null;
  }
  async orderNumber(args: { phoneNumber: string }): Promise<{ phoneNumberId: string }> {
    this.orderCalls.push(args);
    return { phoneNumberId: `pn_${this.orderCalls.length}` };
  }
  async assignNumber(args: {
    phoneNumberId: string;
    messagingProfileId: string;
  }): Promise<void> {
    const ordered = this.orderCalls[this.orderCalls.length - 1];
    if (ordered) {
      this.assignedByProfile.set(args.messagingProfileId, {
        phoneNumber: ordered.phoneNumber,
        phoneNumberId: args.phoneNumberId,
      });
    }
  }
}

describe('tenant lifecycle transitions (persistence)', () => {
  it('creates a real new tenant fail-closed: pending, unprovisioned, billing none, security keys_missing', async () => {
    const tenant = await newTenantViaService(selfServe, 'Fresh signup');

    expect(tenant.status).toBe('pending');
    expect(tenant.provisioningState).toBe('unprovisioned');
    expect(tenant.billingState).toBe('none');
    // Honest security_state: a fresh tenant is fail-closed until the
    // credential-health verifier confirms required send credentials (69d1858ffdd1).
    expect(tenant.securityState).toBe('keys_missing');
  });

  it('a legal status transition succeeds, changes the value, and emits ONE audit event', async () => {
    const tenant = await createTestTenant(); // born active+ready via fixture
    const r = await suspendTenant({ actor: admin, tenantId: tenant.id, reason: 'nonpayment' });
    expect(r.changed).toBe(true);
    expect(r.tenant.status).toBe('suspended');

    const stored = mustBeDefined(await getTenantById(tenant.id));
    expect(stored.status).toBe('suspended');

    const events = await listEvents(tenant.id, { eventType: 'tenant_status_changed' });
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({
      dimension: 'status',
      from: 'active',
      to: 'suspended',
      reason: 'nonpayment',
    });
  });

  it('rejects an illegal status transition with a typed error and emits NO event', async () => {
    const tenant = await createTestTenant();
    await archiveTenant({ actor: admin, tenantId: tenant.id });
    // archived is terminal; active is not reachable from it.
    await expect(
      transitionStatus(tenant.id, 'active', { actor: 'founder' }),
    ).rejects.toBeInstanceOf(IllegalLifecycleTransitionError);

    const stored = mustBeDefined(await getTenantById(tenant.id));
    expect(stored.status).toBe('archived');
    // Only the archive event exists; the rejected transition emitted nothing.
    const events = await listEvents(tenant.id, { eventType: 'tenant_status_changed' });
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({ to: 'archived' });
  });

  it('is idempotent: re-applying the same transition is a no-op that emits NO second event', async () => {
    const tenant = await createTestTenant();
    const first = await suspendTenant({ actor: admin, tenantId: tenant.id });
    expect(first.changed).toBe(true);
    const second = await suspendTenant({ actor: admin, tenantId: tenant.id });
    expect(second.changed).toBe(false);
    expect(second.tenant.status).toBe('suspended');

    const events = await listEvents(tenant.id, { eventType: 'tenant_status_changed' });
    expect(events).toHaveLength(1); // only the first real change emitted
  });

  it('the three separate state machines transition independently + audited', async () => {
    const tenant = await createTestTenant();
    await setBillingState({ actor: admin, tenantId: tenant.id, billingState: 'past_due' });
    await setSecurityState({ actor: admin, tenantId: tenant.id, securityState: 'keys_missing' });
    await setProvisioningState({
      actor: admin,
      tenantId: tenant.id,
      provisioningState: 'unprovisioned',
    });
    const stored = mustBeDefined(await getTenantById(tenant.id));
    expect(stored.status).toBe('active'); // unchanged — orthogonal
    expect(stored.billingState).toBe('past_due');
    expect(stored.securityState).toBe('keys_missing');
    expect(stored.provisioningState).toBe('unprovisioned');

    expect(await listEvents(tenant.id, { eventType: 'tenant_billing_state_changed' })).toHaveLength(
      1,
    );
    expect(
      await listEvents(tenant.id, { eventType: 'tenant_security_state_changed' }),
    ).toHaveLength(1);
    expect(
      await listEvents(tenant.id, { eventType: 'tenant_provisioning_state_changed' }),
    ).toHaveLength(1);
  });
});

describe('provisioning service — authority model', () => {
  it('self_serve creates a PENDING + unprovisioned tenant', async () => {
    const tenant = await newTenantViaService(selfServe, 'Self Serve Co');
    expect(tenant.status).toBe('pending');
    expect(tenant.provisioningState).toBe('unprovisioned');
  });

  it('self_serve CANNOT activate a tenant (gated promotion forbidden)', async () => {
    const tenant = await newTenantViaService(selfServe, 'NoSelfActivate Co');
    await expect(activateTenant({ actor: selfServe, tenantId: tenant.id })).rejects.toBeInstanceOf(
      LifecycleAuthorityError,
    );
    const stored = mustBeDefined(await getTenantById(tenant.id));
    expect(stored.status).toBe('pending'); // still pending — never self-activated
  });

  it('platform_admin CAN activate a pending tenant', async () => {
    const tenant = await newTenantViaService(admin, 'AdminActivate Co');
    const r = await activateTenant({ actor: admin, tenantId: tenant.id });
    expect(r.changed).toBe(true);
    expect(r.tenant.status).toBe('active');
  });

  it('tenant_owner is scoped to their OWN tenant', async () => {
    const tenant = await createTestTenant();
    const owner: LifecycleActor = {
      kind: 'tenant_owner',
      id: 'op-owner',
      tenantId: tenant.id,
    };
    // Owner may drive their own provisioning state.
    await expect(
      setProvisioningState({
        actor: owner,
        tenantId: tenant.id,
        provisioningState: 'provisioning',
      }),
    ).resolves.toBeTruthy();
    // Owner may NOT suspend (platform authority).
    await expect(suspendTenant({ actor: owner, tenantId: tenant.id })).rejects.toBeInstanceOf(
      LifecycleAuthorityError,
    );
    // Owner may NOT touch a DIFFERENT tenant.
    const other = await createTestTenant();
    await expect(
      setProvisioningState({ actor: owner, tenantId: other.id, provisioningState: 'failed' }),
    ).rejects.toBeInstanceOf(LifecycleAuthorityError);
  });
});

describe('provisioning service — provisionTenantNumberForLifecycle (builds on F-007)', () => {
  it('drives provisioning_state to ready and is idempotent (re-run orders no 2nd number)', async () => {
    const tenant = await newTenantViaService(admin, 'Provision Co');
    const client = new FakeTelnyxProvisioningClient();
    const signet = getSignet();

    const first = await provisionTenantNumberForLifecycle({
      actor: admin,
      tenantId: tenant.id,
      baseUrl: 'https://app.reeve.tools',
      client,
      signet,
    });
    expect(first.alreadyProvisioned).toBe(false);
    expect(first.phoneNumber).toBe('+15555550123');
    expect(first.tenant.provisioningState).toBe('ready');
    expect(client.orderCalls).toHaveLength(1);

    // Re-run: F-007 idempotency means no second order; state stays ready.
    const second = await provisionTenantNumberForLifecycle({
      actor: admin,
      tenantId: tenant.id,
      baseUrl: 'https://app.reeve.tools',
      client,
      signet,
    });
    expect(second.alreadyProvisioned).toBe(true);
    expect(second.tenant.provisioningState).toBe('ready');
    expect(client.orderCalls).toHaveLength(1); // STILL one — no double-provision
  });

  it('marks provisioning_state failed when the underlying provision throws', async () => {
    const tenant = await newTenantViaService(admin, 'Fail Co');
    const client = new FakeTelnyxProvisioningClient();
    client.candidateNumber = null; // no numbers available → provisionTenantNumber throws

    await expect(
      provisionTenantNumberForLifecycle({
        actor: admin,
        tenantId: tenant.id,
        baseUrl: 'https://app.reeve.tools',
        client,
        signet: getSignet(),
      }),
    ).rejects.toThrow();

    const stored = mustBeDefined(await getTenantById(tenant.id));
    expect(stored.provisioningState).toBe('failed');
  });
});

describe('effective_external_authority composition (I/O-aware)', () => {
  async function authorityFor(tenantId: TenantId) {
    return effectiveExternalAuthorityForTenant(tenantId);
  }

  it('ALLOWS a fully ready+active+billing-active+healthy tenant (system safe in tests)', async () => {
    const tenant = await createTestTenant();
    expect((await authorityFor(tenant.id)).allowed).toBe(true);
  });

  it('DENIES status_not_active for a suspended tenant', async () => {
    const tenant = await createTestTenant();
    await suspendTenant({ actor: admin, tenantId: tenant.id });
    const a = await authorityFor(tenant.id);
    expect(a.allowed).toBe(false);
    expect(a.reason).toBe('status_not_active');
  });

  it('DENIES not_provisioned when provisioning_state is not ready', async () => {
    const tenant = await createTestTenant();
    await setProvisioningState({
      actor: admin,
      tenantId: tenant.id,
      provisioningState: 'unprovisioned',
    });
    const a = await authorityFor(tenant.id);
    expect(a.allowed).toBe(false);
    expect(a.reason).toBe('not_provisioned');
  });

  it('DENIES billing_blocked when billing is past_due', async () => {
    const tenant = await createTestTenant();
    await setBillingState({ actor: admin, tenantId: tenant.id, billingState: 'past_due' });
    const a = await authorityFor(tenant.id);
    expect(a.allowed).toBe(false);
    expect(a.reason).toBe('billing_blocked');
  });

  it('DENIES security_unhealthy when keys are missing', async () => {
    const tenant = await createTestTenant();
    await setSecurityState({ actor: admin, tenantId: tenant.id, securityState: 'keys_missing' });
    const a = await authorityFor(tenant.id);
    expect(a.allowed).toBe(false);
    expect(a.reason).toBe('security_unhealthy');
  });

  it('a resumed tenant regains authority', async () => {
    const tenant = await createTestTenant();
    await suspendTenant({ actor: admin, tenantId: tenant.id });
    expect((await authorityFor(tenant.id)).allowed).toBe(false);
    await resumeTenant({ actor: admin, tenantId: tenant.id });
    expect((await authorityFor(tenant.id)).allowed).toBe(true);
  });

  // Reference ProvisioningInFlightError so the import is used + documents the
  // typed contract a concurrent provisioning run surfaces (covered by F-007's
  // own suite; here we just assert the type exists in this layer).
  it('ProvisioningInFlightError is the typed signal for a lost provisioning claim', () => {
    const err = new ProvisioningInFlightError('tenant-x' as TenantId);
    expect(err.name).toBe('ProvisioningInFlightError');
  });
});
