// Honest security_state: derive a tenant's credential health from OBSERVED
// Signet credential presence — replacing the asserted 'healthy' stub so the
// effective_external_authority security dimension means what it says (kindex
// 69d1858ffdd1; C-provisioning-authority: a state that contributes to
// effective_external_authority is an authority grant, not a convenience flag).
//
// COARSE tenant-level signal. The per-action LIVE gate remains the F-001 Signet
// capability preflight at ship time: a send is blocked when its specific
// credential is absent/expired regardless of this column. This module keeps the
// tenant-level column reflecting reality (with recorded evidence) instead of
// asserting 'healthy'.
//
// 'suspended' is a MANUAL security-incident state a platform admin sets; the
// verifier NEVER auto-derives or clears it — it only reconciles
// healthy <-> keys_missing from credential presence.

import type { LifecycleActor } from '../domain/tenant-lifecycle.js';
import type { SecurityState, TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import { getOnboardingState } from '../persistence/tenant-onboarding.js';
import { getTenantById, listAllActiveTenants } from '../persistence/tenants.js';
import type { SignetClient } from '../signet/interface.js';
import { getSignet } from '../signet/stub.js';
import { setSecurityState } from './provisioning-service.js';

// The platform actor under which the verifier records security_state.
// set_security_state is admin-only authority; the VERIFIED credential check is
// what grants it — a stable system marker so the audit trail shows the source
// (mirrors the system:stripe-webhook + service:provisioning markers).
export const CREDENTIAL_HEALTH_ACTOR: LifecycleActor = {
  kind: 'platform_admin',
  id: 'system:credential-health',
};

export interface RequiredCredential {
  readonly vendor: string;
  readonly credentialKey: string;
}

// The send-channel credentials. SMS (telnyx sender_number) is the baseline
// channel every tenant provisions; email (google oauth_access_token) is the
// inbox/calendar channel an operator may skip during onboarding. The OAuth
// refresh-token longevity path is the F-001 preflight's + the OAuth-hardening
// tasks' concern, not this coarse presence signal.
const SMS_SEND_CREDENTIAL: RequiredCredential = {
  vendor: 'telnyx',
  credentialKey: 'sender_number',
};
const EMAIL_SEND_CREDENTIAL: RequiredCredential = {
  vendor: 'google',
  credentialKey: 'oauth_access_token',
};

// The both-channels set, for direct/unit use. The reconciler derives the
// per-tenant required set from enabled channels (requiredCredentialsForTenant).
export const DEFAULT_REQUIRED_SEND_CREDENTIALS: readonly RequiredCredential[] = [
  SMS_SEND_CREDENTIAL,
  EMAIL_SEND_CREDENTIAL,
];

// Derive the required send credentials from the tenant's ENABLED channels
// (PR #55 review #246). SMS is the baseline every tenant provisions; email is
// required UNLESS the operator explicitly skipped inbox/calendar during
// onboarding (skip_inbox_calendar -> onboarding step_data['4'].skipped, which
// persists durably as a JSONB-merged per-step record). This stops a deliberately
// SMS-only tenant from being flagged keys_missing for a channel it opted out of.
export async function requiredCredentialsForTenant(
  tenantId: TenantId,
): Promise<readonly RequiredCredential[]> {
  const onboarding = await getOnboardingState(tenantId);
  const step4 = onboarding?.stepData?.['4'];
  const emailSkipped =
    typeof step4 === 'object' &&
    step4 !== null &&
    (step4 as Record<string, unknown>).skipped === true;
  return emailSkipped ? [SMS_SEND_CREDENTIAL] : [SMS_SEND_CREDENTIAL, EMAIL_SEND_CREDENTIAL];
}

export interface CredentialHealth {
  // healthy when every required credential is present; keys_missing otherwise.
  // Never 'suspended' (manual-only).
  readonly derived: 'healthy' | 'keys_missing';
  readonly checked: readonly RequiredCredential[];
  readonly present: readonly RequiredCredential[];
  readonly missing: readonly RequiredCredential[];
}

// Read each required credential from Signet and classify presence. A credential
// counts as present when Signet returns a non-null vault entry with a non-empty
// value. (Expiry/refresh nuance is the F-001 preflight's job at ship time; this
// coarse signal is about presence.)
export async function deriveTenantCredentialHealth(args: {
  readonly tenantId: TenantId;
  readonly signet?: SignetClient;
  readonly required?: readonly RequiredCredential[];
}): Promise<CredentialHealth> {
  const signet = args.signet ?? getSignet();
  const required = args.required ?? DEFAULT_REQUIRED_SEND_CREDENTIALS;
  const present: RequiredCredential[] = [];
  const missing: RequiredCredential[] = [];
  for (const req of required) {
    const cred = await signet.get(args.tenantId, req.vendor, req.credentialKey);
    if (cred !== null && cred.value.length > 0) {
      present.push(req);
    } else {
      missing.push(req);
    }
  }
  return {
    derived: missing.length === 0 ? 'healthy' : 'keys_missing',
    checked: required,
    present,
    missing,
  };
}

export interface ReconcileSecurityStateResult {
  readonly tenantId: TenantId;
  // The security_state after reconciliation (unchanged when suspended-preserved).
  readonly securityState: SecurityState;
  readonly derived: 'healthy' | 'keys_missing';
  readonly changed: boolean;
  // True when a manual 'suspended' was preserved (the verifier did not touch it).
  readonly preservedSuspended: boolean;
  readonly missing: readonly RequiredCredential[];
}

// Derive + RECORD the tenant's security_state from observed credential presence.
// Preserves a manual 'suspended' (a security incident the verifier must not
// clear). Records the evidence in the transition reason. Idempotent: a no-op
// self-transition does not re-audit (transitionSecurityState short-circuits it).
export async function reconcileTenantSecurityState(args: {
  readonly tenantId: TenantId;
  readonly signet?: SignetClient;
  readonly required?: readonly RequiredCredential[];
}): Promise<ReconcileSecurityStateResult> {
  const signet = args.signet ?? getSignet();
  const tenant = await getTenantById(args.tenantId);
  if (!tenant) {
    throw new Error(`reconcileTenantSecurityState: tenant ${args.tenantId} not found`);
  }

  // Channel-derived required set (unless the caller pinned one): an SMS-only
  // tenant that skipped inbox/calendar is not flagged for missing email creds.
  const required = args.required ?? (await requiredCredentialsForTenant(args.tenantId));
  const health = await deriveTenantCredentialHealth({
    tenantId: args.tenantId,
    signet,
    required,
  });

  // Never auto-clear a manual security-incident suspension. The verifier only
  // moves between healthy <-> keys_missing.
  if (tenant.securityState === 'suspended') {
    logger.info(
      { tenantId: args.tenantId, derived: health.derived },
      'credential-health: tenant suspended (manual incident); preserving — verifier does not auto-clear',
    );
    return {
      tenantId: args.tenantId,
      securityState: 'suspended',
      derived: health.derived,
      changed: false,
      preservedSuspended: true,
      missing: health.missing,
    };
  }

  const missingDesc = health.missing.map((m) => `${m.vendor}/${m.credentialKey}`).join(',');
  const result = await setSecurityState({
    actor: CREDENTIAL_HEALTH_ACTOR,
    tenantId: args.tenantId,
    securityState: health.derived,
    reason:
      health.derived === 'healthy'
        ? 'credential-health: all required send credentials present'
        : `credential-health: missing required credentials [${missingDesc}]`,
  });

  return {
    tenantId: args.tenantId,
    securityState: result.tenant.securityState,
    derived: health.derived,
    changed: result.changed,
    preservedSuspended: false,
    missing: health.missing,
  };
}

export interface ReconcileBatchResult {
  readonly reconciled: number;
  readonly changed: number;
  readonly failed: number;
}

// Reconcile EVERY active tenant's security_state from observed credential
// presence. Runs on a cron (scheduler) so a revoked credential is reflected in
// the coarse tenant signal without waiting for the next send (which F-001 blocks
// anyway). A per-tenant failure is logged and does not abort the batch.
export async function reconcileAllActiveTenantsSecurityState(args?: {
  readonly signet?: SignetClient;
}): Promise<ReconcileBatchResult> {
  const tenants = await listAllActiveTenants();
  let changed = 0;
  let failed = 0;
  for (const tenant of tenants) {
    try {
      const result = await reconcileTenantSecurityState({
        tenantId: tenant.id,
        ...(args?.signet !== undefined ? { signet: args.signet } : {}),
      });
      if (result.changed) changed += 1;
    } catch (err) {
      failed += 1;
      logger.error(
        { tenantId: tenant.id, err: err instanceof Error ? err.message : String(err) },
        'credential-health: per-tenant reconcile failed; continuing batch',
      );
    }
  }
  return { reconciled: tenants.length, changed, failed };
}
