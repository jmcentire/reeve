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

// Capability preflight: does this tenant hold the credential an action
// of `actionType` requires before it may touch an external system?
//
// `SignetPreflight` is the canonical preflight-result type. It lives
// here (in `signet/`) rather than in `hypervisor/` because the module
// dependency rules (CLAUDE.md) forbid `signet/` from importing
// `hypervisor/`, while `hypervisor/` is allowed to import `signet/`.
// The hypervisor's `decision.ts` imports this type from here so there
// is exactly one definition.
export interface SignetPreflight {
  readonly allowed: boolean;
  readonly reason?: string;
  // Authority-receipt metadata. Optional for injected test doubles and older
  // out-of-process clients; the real stub always supplies it. Ship-time code
  // re-derives it from the canonical capability map when absent.
  readonly capabilityClassification?: 'required' | 'deferred' | 'none' | 'unknown';
  readonly requiredCapabilities?: readonly string[];
  readonly deferredActionType?: string;
  readonly deferredRequiredCapabilities?: readonly string[];
}

export interface PreflightArgs {
  readonly tenantId: TenantId;
  readonly actionType: string;
}

export interface SignetClient {
  put(args: PutCredentialArgs): Promise<void>;
  get(tenantId: TenantId, vendor: string, credentialKey: string): Promise<VaultCredential | null>;
  delete(tenantId: TenantId, vendor: string, credentialKey: string): Promise<void>;
  list(tenantId: TenantId, vendor?: string): Promise<readonly VaultCredential[]>;
  // Capability hard-gate. Returns `{ allowed: true }` when the action
  // needs no external credential or the tenant holds a non-expired one;
  // `{ allowed: false, reason }` otherwise. MUST fail closed: any error
  // resolving the requirement yields `allowed: false`.
  preflight(args: PreflightArgs): Promise<SignetPreflight>;
}
