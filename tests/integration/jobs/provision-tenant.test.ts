// Tenant provisioning orchestrator. Real signet stub for the vault
// write; FakeTelnyxProvisioningClient captures the API calls so we can
// assert the script does what it claims (find/create profile + app,
// search + order + assign + write vault).

import { afterAll, describe, expect, it } from 'vitest';
import { AmbiguousDispatchError } from '../../../src/adapters/dispatch-errors.js';
import {
  PROVISION_NUMBER_OP_KIND,
  ProvisioningInFlightError,
  provisionTenantNumber,
  registerProvisionNumberReconciler,
} from '../../../src/jobs/provision-tenant.js';
import type { TelnyxProvisioningClient } from '../../../src/jobs/provision-tenant.js';
import { reconcileStaleOperations } from '../../../src/observability/operations/index.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { claimAndStart } from '../../../src/persistence/operation-manifest.js';
import { getPool } from '../../../src/persistence/pool.js';
import { getSignet } from '../../../src/signet/stub.js';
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

class FakeTelnyxProvisioningClient implements TelnyxProvisioningClient {
  readonly profileCalls: { name: string; webhookUrl: string }[] = [];
  readonly appCalls: { name: string; webhookUrl: string }[] = [];
  readonly searchCalls: { areaCode: string | null }[] = [];
  readonly orderCalls: { phoneNumber: string }[] = [];
  readonly assignCalls: {
    phoneNumberId: string;
    messagingProfileId: string;
    callControlAppId: string;
  }[] = [];
  assignError: Error | null = null;
  orderError: Error | null = null;

  // Pre-existing resources that find-or-create should reuse.
  readonly preExistingProfiles = new Map<string, string>();
  readonly preExistingApps = new Map<string, string>();
  // Number search result. Set to null to simulate "no numbers available".
  candidateNumber: string | null = '+15555550100';
  // Purchased numbers that exist in the Telnyx account even before they are
  // assigned to a Messaging Profile. orderNumber populates this so tests can
  // model the order -> assign crash window.
  readonly ownedByPhone = new Map<string, { phoneNumber: string; phoneNumberId: string }>();
  // GAP-F-007b: numbers already assigned to a Messaging Profile, keyed by
  // messagingProfileId. Populated by assignNumber so a re-run's
  // check-then-order probe finds the already-ordered number. Tests can
  // also pre-seed it to simulate "ordered before crash".
  readonly assignedByProfile = new Map<string, { phoneNumber: string; phoneNumberId: string }>();
  readonly findAssignedCalls: { messagingProfileId: string }[] = [];
  readonly findOwnedCalls: { phoneNumber: string }[] = [];

  async findOrCreateMessagingProfile(args: {
    name: string;
    webhookUrl: string;
  }): Promise<string> {
    this.profileCalls.push(args);
    const existing = this.preExistingProfiles.get(args.name);
    if (existing) return existing;
    const id = `mp_${this.profileCalls.length}`;
    this.preExistingProfiles.set(args.name, id);
    return id;
  }

  async findOrCreateCallControlApplication(args: {
    name: string;
    webhookUrl: string;
  }): Promise<string> {
    this.appCalls.push(args);
    const existing = this.preExistingApps.get(args.name);
    if (existing) return existing;
    const id = `cc_${this.appCalls.length}`;
    this.preExistingApps.set(args.name, id);
    return id;
  }

  async searchAvailableNumber(args: {
    countryCode: 'US';
    areaCode: string | null;
  }): Promise<string | null> {
    this.searchCalls.push({ areaCode: args.areaCode });
    return this.candidateNumber;
  }

  async findAssignedNumber(args: {
    messagingProfileId: string;
  }): Promise<{ phoneNumber: string; phoneNumberId: string } | null> {
    this.findAssignedCalls.push(args);
    return this.assignedByProfile.get(args.messagingProfileId) ?? null;
  }

  async findOwnedNumberByPhoneNumber(args: {
    phoneNumber: string;
  }): Promise<{ phoneNumber: string; phoneNumberId: string } | null> {
    this.findOwnedCalls.push(args);
    return this.ownedByPhone.get(args.phoneNumber) ?? null;
  }

  async orderNumber(args: { phoneNumber: string }): Promise<{ phoneNumberId: string }> {
    this.orderCalls.push(args);
    if (this.orderError) throw this.orderError;
    const ordered = {
      phoneNumber: args.phoneNumber,
      phoneNumberId: `pn_${this.orderCalls.length}`,
    };
    this.ownedByPhone.set(args.phoneNumber, ordered);
    return { phoneNumberId: ordered.phoneNumberId };
  }

  async assignNumber(args: {
    phoneNumberId: string;
    messagingProfileId: string;
    callControlAppId: string;
  }): Promise<void> {
    this.assignCalls.push(args);
    if (this.assignError) throw this.assignError;
    // Once assigned, the number is discoverable by the check-then-order
    // probe (mirrors Telnyx: the ordered number now belongs to the
    // profile even if the run crashes before the vault write).
    const ordered = this.orderCalls[this.orderCalls.length - 1];
    if (ordered) {
      this.assignedByProfile.set(args.messagingProfileId, {
        phoneNumber: ordered.phoneNumber,
        phoneNumberId: args.phoneNumberId,
      });
    }
  }
}

describe('provisionTenantNumber', () => {
  it('mints a profile + app, orders a number, assigns it, and writes signet vault', async () => {
    const tenant = await createTestTenant();
    const client = new FakeTelnyxProvisioningClient();
    const signet = getSignet();

    const result = await provisionTenantNumber({
      tenantId: tenant.id,
      baseUrl: 'https://app.reeve.tools',
      client,
      signet,
    });

    expect(result.alreadyProvisioned).toBe(false);
    expect(result.phoneNumber).toBe('+15555550100');

    // Profile + app each created exactly once with the tenant's
    // webhook URLs.
    expect(client.profileCalls).toHaveLength(1);
    expect(client.profileCalls[0]?.webhookUrl).toBe(
      `https://app.reeve.tools/webhooks/telnyx/${tenant.id}/sms`,
    );
    expect(client.appCalls).toHaveLength(1);
    expect(client.appCalls[0]?.webhookUrl).toBe(
      `https://app.reeve.tools/webhooks/telnyx/${tenant.id}/voice`,
    );

    // One search, one order, one assign, all to the same number.
    expect(client.searchCalls).toHaveLength(1);
    expect(client.orderCalls).toEqual([{ phoneNumber: '+15555550100' }]);
    expect(client.assignCalls).toHaveLength(1);
    expect(client.assignCalls[0]?.phoneNumberId).toBe('pn_1');

    // Signet vault now has the sender number.
    const vault = await signet.get(tenant.id, 'telnyx', 'sender_number');
    expect(vault?.value).toBe('+15555550100');
  });

  it('passes the area code through when provided', async () => {
    const tenant = await createTestTenant();
    const client = new FakeTelnyxProvisioningClient();
    client.candidateNumber = '+14155550100';
    await provisionTenantNumber({
      tenantId: tenant.id,
      baseUrl: 'https://app.reeve.tools',
      areaCode: '415',
      client,
      signet: getSignet(),
    });
    expect(client.searchCalls[0]?.areaCode).toBe('415');
  });

  it('is idempotent: re-running on a provisioned tenant returns alreadyProvisioned without ordering', async () => {
    const tenant = await createTestTenant();
    const client = new FakeTelnyxProvisioningClient();
    const signet = getSignet();

    const first = await provisionTenantNumber({
      tenantId: tenant.id,
      baseUrl: 'https://app.reeve.tools',
      client,
      signet,
    });
    expect(first.alreadyProvisioned).toBe(false);

    const second = await provisionTenantNumber({
      tenantId: tenant.id,
      baseUrl: 'https://app.reeve.tools',
      client,
      signet,
    });
    expect(second.alreadyProvisioned).toBe(true);
    expect(second.phoneNumber).toBe(first.phoneNumber);

    // No second order or assign happened.
    expect(client.orderCalls).toHaveLength(1);
    expect(client.assignCalls).toHaveLength(1);
  });

  it('throws when no available numbers match', async () => {
    const tenant = await createTestTenant();
    const client = new FakeTelnyxProvisioningClient();
    client.candidateNumber = null;

    await expect(
      provisionTenantNumber({
        tenantId: tenant.id,
        baseUrl: 'https://app.reeve.tools',
        areaCode: '999',
        client,
        signet: getSignet(),
      }),
    ).rejects.toThrow(/no available numbers/);

    // Vault was not written.
    const vault = await getSignet().get(tenant.id, 'telnyx', 'sender_number');
    expect(vault).toBeNull();
  });

  it('reuses pre-existing Telnyx profile/app names (idempotent on the Telnyx side too)', async () => {
    const tenant = await createTestTenant();
    const client = new FakeTelnyxProvisioningClient();
    const profileLabel = `reeve-${String(tenant.id).slice(0, 8)}`;
    client.preExistingProfiles.set(profileLabel, 'mp_existing');
    client.preExistingApps.set(profileLabel, 'cc_existing');

    const result = await provisionTenantNumber({
      tenantId: tenant.id,
      baseUrl: 'https://app.reeve.tools',
      client,
      signet: getSignet(),
    });
    expect(result.messagingProfileId).toBe('mp_existing');
    expect(result.callControlAppId).toBe('cc_existing');
  });

  it('does NOT order a second number when a prior run crashed mid-window (GAP-F-007d)', async () => {
    // Model a mid-window crash: a prior run claimed the provisioning op
    // (in_flight) and ordered a number, then died BEFORE the signet vault
    // write. So: no sender_number in the vault (idempotency short-circuit
    // does not fire) AND an in_flight manifest row keyed on
    // provision:<tenantId>. A re-run must LOSE the claim and order NOTHING.
    const tenant = await createTestTenant();
    const client = new FakeTelnyxProvisioningClient();

    // The stranded in_flight row from the crashed attempt.
    const claimed = await claimAndStart({
      instanceId: 'crashed-instance',
      opId: `provision:${tenant.id}`,
      opKind: PROVISION_NUMBER_OP_KIND,
      payload: { tenantId: tenant.id },
      tenantId: tenant.id,
    });
    expect(claimed).not.toBeNull();

    await expect(
      provisionTenantNumber({
        tenantId: tenant.id,
        baseUrl: 'https://app.reeve.tools',
        client,
        signet: getSignet(),
      }),
    ).rejects.toBeInstanceOf(ProvisioningInFlightError);

    // No number was ordered or assigned on the re-run.
    expect(client.orderCalls).toHaveLength(0);
    expect(client.assignCalls).toHaveLength(0);
    // And the vault still has no sender_number — nothing was billed twice.
    const vault = await getSignet().get(tenant.id, 'telnyx', 'sender_number');
    expect(vault).toBeNull();
  });

  it('reuses an already-ordered number via check-then-order when the vault write was lost (GAP-F-007b)', async () => {
    // Variant: the prior attempt ordered AND assigned a number to the
    // profile, then crashed before the vault write — but its manifest row
    // already cleared (e.g. reconciler marked it done/quarantined and a
    // human re-ran). The op claim now succeeds, but check-then-order finds
    // the assigned number and reuses it rather than ordering a second.
    const tenant = await createTestTenant();
    const client = new FakeTelnyxProvisioningClient();
    const profileLabel = `reeve-${String(tenant.id).slice(0, 8)}`;
    // Pre-seed: the profile already exists with a number assigned to it.
    client.preExistingProfiles.set(profileLabel, 'mp_existing');
    client.preExistingApps.set(profileLabel, 'cc_existing');
    client.assignedByProfile.set('mp_existing', {
      phoneNumber: '+15555559999',
      phoneNumberId: 'pn_prior',
    });

    const result = await provisionTenantNumber({
      tenantId: tenant.id,
      baseUrl: 'https://app.reeve.tools',
      client,
      signet: getSignet(),
    });

    expect(result.phoneNumber).toBe('+15555559999');
    // No NEW order — the existing number was reused.
    expect(client.orderCalls).toHaveLength(0);
    expect(client.findAssignedCalls).toHaveLength(1);
    // Vault was repaired with the reused number.
    const vault = await getSignet().get(tenant.id, 'telnyx', 'sender_number');
    expect(vault?.value).toBe('+15555559999');
  });

  it('recovers an ordered-but-unassigned number without ordering a second one (GAP-F-007d)', async () => {
    const tenant = await createTestTenant();
    const client = new FakeTelnyxProvisioningClient();
    const signet = getSignet();
    client.assignError = new Error('Telnyx assign timed out');

    await expect(
      provisionTenantNumber({
        tenantId: tenant.id,
        baseUrl: 'https://app.reeve.tools',
        client,
        signet,
      }),
    ).rejects.toThrow(/assign\/vault step failed/);

    // The paid order happened exactly once, but assignment failed before the
    // vault write. The durable cursor must let recovery resume the same phone.
    expect(client.orderCalls).toHaveLength(1);
    expect(client.assignCalls).toHaveLength(1);
    expect(await signet.get(tenant.id, 'telnyx', 'sender_number')).toBeNull();

    client.assignError = null;
    registerProvisionNumberReconciler({
      client,
      signet,
      baseUrl: 'https://app.reeve.tools',
    });
    const reports = await reconcileStaleOperations({ olderThanMs: 0, limit: 10 });
    const report = reports.find((r) => r.opId === `provision:${tenant.id}`);
    expect(report?.verdict).toBe('recovered');
    expect(report?.probeOutcome).toBe('not_started');

    // Recovery assigned the already-owned number and repaired the vault.
    expect(client.orderCalls).toHaveLength(1);
    expect(client.assignCalls).toHaveLength(2);
    expect((await signet.get(tenant.id, 'telnyx', 'sender_number'))?.value).toBe('+15555550100');
  });

  it('quarantines an ambiguous order response instead of retrying a second paid order', async () => {
    const tenant = await createTestTenant();
    const client = new FakeTelnyxProvisioningClient();
    const signet = getSignet();
    client.orderError = new Error('Telnyx order timed out');

    await expect(
      provisionTenantNumber({
        tenantId: tenant.id,
        baseUrl: 'https://app.reeve.tools',
        client,
        signet,
      }),
    ).rejects.toBeInstanceOf(AmbiguousDispatchError);

    expect(client.orderCalls).toHaveLength(1);
    expect(client.assignCalls).toHaveLength(0);

    const manifest = await getPool().query<{
      status: string;
      dispatch_attempted_at: Date | null;
      payload: Record<string, unknown>;
    }>(
      `SELECT status, dispatch_attempted_at, payload
         FROM operation_manifest
        WHERE op_id = $1
        ORDER BY started_at DESC
        LIMIT 1`,
      [`provision:${tenant.id}`],
    );
    expect(manifest.rows[0]?.status).toBe('quarantined');
    expect(manifest.rows[0]?.dispatch_attempted_at).not.toBeNull();
    expect(manifest.rows[0]?.payload.candidatePhoneNumber).toBe('+15555550100');

    await expect(
      provisionTenantNumber({
        tenantId: tenant.id,
        baseUrl: 'https://app.reeve.tools',
        client,
        signet,
      }),
    ).rejects.toBeInstanceOf(ProvisioningInFlightError);
    expect(client.orderCalls).toHaveLength(1);
  });

  it('handles a baseUrl that has a trailing slash without doubling it in the webhook path', async () => {
    const tenant = await createTestTenant();
    const client = new FakeTelnyxProvisioningClient();
    await provisionTenantNumber({
      tenantId: tenant.id,
      baseUrl: 'https://app.reeve.tools/',
      client,
      signet: getSignet(),
    });
    expect(client.profileCalls[0]?.webhookUrl).toBe(
      `https://app.reeve.tools/webhooks/telnyx/${tenant.id}/sms`,
    );
  });
});
