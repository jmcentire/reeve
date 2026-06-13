// Unit tests for the credential-health derivation (pure over a fake Signet).
// The honest-security-state fix: security_state must reflect OBSERVED required
// credential presence, not an asserted stub.

import { describe, expect, it } from 'vitest';
import { tenantId as toTenantId } from '../../src/domain/types.js';
import {
  DEFAULT_REQUIRED_SEND_CREDENTIALS,
  deriveTenantCredentialHealth,
} from '../../src/jobs/credential-health.js';
import type {
  PreflightArgs,
  PutCredentialArgs,
  SignetClient,
  SignetPreflight,
  VaultCredential,
} from '../../src/signet/interface.js';

const TID = toTenantId('11111111-1111-1111-1111-111111111111');

// Minimal in-memory Signet for the pure derivation test.
class FakeSignet implements SignetClient {
  private readonly creds = new Map<string, VaultCredential>();
  private key(vendor: string, credentialKey: string): string {
    return `${vendor}:${credentialKey}`;
  }
  async put(args: PutCredentialArgs): Promise<void> {
    this.creds.set(this.key(args.vendor, args.credentialKey), {
      tenantId: args.tenantId,
      vendor: args.vendor,
      credentialKey: args.credentialKey,
      value: args.value,
      expiresAt: args.expiresAt ?? null,
    });
  }
  async get(
    _tenantId: typeof TID,
    vendor: string,
    credentialKey: string,
  ): Promise<VaultCredential | null> {
    return this.creds.get(this.key(vendor, credentialKey)) ?? null;
  }
  async delete(_tenantId: typeof TID, vendor: string, credentialKey: string): Promise<void> {
    this.creds.delete(this.key(vendor, credentialKey));
  }
  async list(): Promise<readonly VaultCredential[]> {
    return [...this.creds.values()];
  }
  async preflight(_args: PreflightArgs): Promise<SignetPreflight> {
    return { allowed: true };
  }
}

async function seedFull(): Promise<FakeSignet> {
  const signet = new FakeSignet();
  await signet.put({
    tenantId: TID,
    vendor: 'google',
    credentialKey: 'oauth_access_token',
    value: 'ya29.x',
  });
  await signet.put({
    tenantId: TID,
    vendor: 'telnyx',
    credentialKey: 'sender_number',
    value: '+15555550100',
  });
  return signet;
}

describe('deriveTenantCredentialHealth', () => {
  it('all required credentials present -> healthy, nothing missing', async () => {
    const signet = await seedFull();
    const h = await deriveTenantCredentialHealth({ tenantId: TID, signet });
    expect(h.derived).toBe('healthy');
    expect(h.missing).toHaveLength(0);
    expect(h.present).toHaveLength(DEFAULT_REQUIRED_SEND_CREDENTIALS.length);
  });

  it('a REVOKED telnyx sender_number -> keys_missing (negative: missing sender)', async () => {
    const signet = await seedFull();
    await signet.delete(TID, 'telnyx', 'sender_number');
    const h = await deriveTenantCredentialHealth({ tenantId: TID, signet });
    expect(h.derived).toBe('keys_missing');
    expect(h.missing).toEqual([{ vendor: 'telnyx', credentialKey: 'sender_number' }]);
  });

  it('a REVOKED google oauth_access_token -> keys_missing (negative: missing OAuth)', async () => {
    const signet = await seedFull();
    await signet.delete(TID, 'google', 'oauth_access_token');
    const h = await deriveTenantCredentialHealth({ tenantId: TID, signet });
    expect(h.derived).toBe('keys_missing');
    expect(h.missing).toEqual([{ vendor: 'google', credentialKey: 'oauth_access_token' }]);
  });

  it('a present-but-EMPTY credential value counts as missing (fail closed)', async () => {
    const signet = await seedFull();
    await signet.put({
      tenantId: TID,
      vendor: 'telnyx',
      credentialKey: 'sender_number',
      value: '',
    });
    const h = await deriveTenantCredentialHealth({ tenantId: TID, signet });
    expect(h.derived).toBe('keys_missing');
  });

  it('honors a custom required set', async () => {
    const signet = await seedFull();
    const h = await deriveTenantCredentialHealth({
      tenantId: TID,
      signet,
      required: [{ vendor: 'housecallpro', credentialKey: 'api_key' }],
    });
    expect(h.derived).toBe('keys_missing');
    expect(h.missing).toEqual([{ vendor: 'housecallpro', credentialKey: 'api_key' }]);
  });
});
