// Signet capability/credential vault. The interface is the same in v0
// (in-DB stub) and v0.1+ (real out-of-process Signet); only the
// implementation differs.
//
// Each tenant has its own logical vault. Credentials are keyed by
// (vendor, credential_key) — e.g. (stripe, connected_account_id),
// (google, oauth_access_token), (plivo, subaccount_auth_token).
//
// Reads return plaintext only inside the application process; the
// underlying storage is encrypted at rest with AES-256-GCM. The
// encryption key is derived from a server-side secret (env-derived in
// the v0 stub; HSM/KMS in real Signet).

import type { TenantId } from '../domain/types.js';

export interface VaultCredential {
  readonly tenantId: TenantId;
  readonly vendor: string;
  readonly credentialKey: string;
  readonly value: string; // plaintext value, only inside the process
  readonly expiresAt: Date | null;
}

export interface PutCredentialArgs {
  readonly tenantId: TenantId;
  readonly vendor: string;
  readonly credentialKey: string;
  readonly value: string;
  readonly expiresAt?: Date | null;
}

export interface SignetClient {
  put(args: PutCredentialArgs): Promise<void>;
  get(tenantId: TenantId, vendor: string, credentialKey: string): Promise<VaultCredential | null>;
  delete(tenantId: TenantId, vendor: string, credentialKey: string): Promise<void>;
  list(tenantId: TenantId, vendor?: string): Promise<readonly VaultCredential[]>;
}
