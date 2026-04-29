// Tenant provisioning orchestrator. Real signet stub for the vault
// write; FakeTelnyxProvisioningClient captures the API calls so we can
// assert the script does what it claims (find/create profile + app,
// search + order + assign + write vault).

import { afterAll, describe, expect, it } from 'vitest';
import { provisionTenantNumber } from '../../../src/jobs/provision-tenant.js';
import type { TelnyxProvisioningClient } from '../../../src/jobs/provision-tenant.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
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

  // Pre-existing resources that find-or-create should reuse.
  readonly preExistingProfiles = new Map<string, string>();
  readonly preExistingApps = new Map<string, string>();
  // Number search result. Set to null to simulate "no numbers available".
  candidateNumber: string | null = '+15555550100';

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

  async orderNumber(args: { phoneNumber: string }): Promise<{ phoneNumberId: string }> {
    this.orderCalls.push(args);
    return { phoneNumberId: `pn_${this.orderCalls.length}` };
  }

  async assignNumber(args: {
    phoneNumberId: string;
    messagingProfileId: string;
    callControlAppId: string;
  }): Promise<void> {
    this.assignCalls.push(args);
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
