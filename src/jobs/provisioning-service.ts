// Provisioning service — the authority-explicit, idempotent, audited entry
// point for tenant lifecycle operations. The super-admin console (next slice)
// and the CLI (ops/scripts/tenant-lifecycle.ts) both call THESE functions;
// authority lives here, never UI-only.
//
// Each function:
//   - takes an EXPLICIT LifecycleActor,
//   - authorizes the actor against the operation via the pure domain authority
//     model (authorizeLifecycleOperation) BEFORE any write,
//   - delegates to the idempotent + audited persistence transitions,
//   - is re-run safe (idempotent re-apply is a no-op).
//
// Authority model (domain/tenant-lifecycle.ts):
//   platform_admin — create/suspend/resume/archive ANY tenant; set any state.
//   tenant_owner   — configure + drive provisioning of their OWN tenant only.
//   self_serve     — create a PENDING tenant + drive its own onboarding only;
//                    CANNOT self-activate (activation requires gates/an admin).

import { loadEnv } from '../config/env.js';
import {
  type LifecycleActor,
  type LifecycleOperation,
  authorizeLifecycleOperation,
  effectiveExternalAuthority,
} from '../domain/tenant-lifecycle.js';
import type {
  BillingState,
  ProvisioningState,
  SecurityState,
  Tenant,
  TenantId,
} from '../domain/types.js';
import { logger } from '../observability/logger.js';
import { getSystemMode } from '../observability/stack-health/index.js';
import { systemSafetyFromMode } from '../observability/stack-health/system-safety.js';
import {
  type TransitionResult,
  transitionBillingState,
  transitionProvisioningState,
  transitionSecurityState,
  transitionStatus,
} from '../persistence/tenant-lifecycle.js';
import { createTenant, getTenantById } from '../persistence/tenants.js';
import type { SignetClient } from '../signet/interface.js';
import { getSignet } from '../signet/stub.js';
import {
  RestTelnyxProvisioningClient,
  type TelnyxProvisioningClient,
  provisionTenantNumber,
} from './provision-tenant.js';

// Thrown when an actor is not authorized for a lifecycle operation. Carries
// the operation + reason so the CLI / console surfaces a precise message.
export class LifecycleAuthorityError extends Error {
  constructor(
    readonly operation: LifecycleOperation,
    readonly actorKind: string,
    reason: string,
  ) {
    super(`authority denied: ${actorKind} may not ${operation} — ${reason}`);
    this.name = 'LifecycleAuthorityError';
  }
}

function authorize(
  actor: LifecycleActor,
  operation: LifecycleOperation,
  targetTenantId?: TenantId,
  desiredProvisioningState?: ProvisioningState,
): void {
  const check = authorizeLifecycleOperation({
    actor,
    operation,
    ...(targetTenantId !== undefined ? { targetTenantId } : {}),
    ...(desiredProvisioningState !== undefined ? { desiredProvisioningState } : {}),
  });
  if (!check.allowed) {
    throw new LifecycleAuthorityError(operation, actor.kind, check.reason);
  }
}

// ─── Actor constructors ────────────────────────────────────────────────

// Build a self_serve LifecycleActor from a server-known marker (an operator
// id, or a pre-account signup-session id). self_serve actors may ONLY create a
// pending tenant and drive their OWN onboarding/provisioning; the authority
// model refuses activate/suspend/archive/billing/security + a direct →ready.
//
// IMPORTANT (kindex C-provisioning-authority): a self_serve actor MUST be
// server-bound to exactly the tenant the session owns before any tenant-scoped
// mutation. For create_tenant there is no tenant yet, so the actor is unbound
// (boundTenantId omitted). For every tenant-scoped op (set_provisioning_state /
// configure_tenant) callers MUST pass boundTenantId — derived from the session,
// NEVER a client field — and the authority model refuses an unbound actor or
// one targeting a different tenant.
export function selfServeActor(marker: string, boundTenantId?: TenantId): LifecycleActor {
  return {
    kind: 'self_serve',
    id: marker,
    ...(boundTenantId !== undefined ? { tenantId: boundTenantId } : {}),
  };
}

// ─── Create ─────────────────────────────────────────────────────────────

export interface ProvisionTenantArgs {
  readonly actor: LifecycleActor;
  readonly name: string;
  readonly timezone?: string;
}

// Mint a new tenant. Born PENDING + unprovisioned regardless of actor — even a
// platform_admin creates a pending tenant; activation is a SEPARATE, gated
// transition (activateTenant). This is what makes "self-serve cannot
// self-activate" structural: the only create path produces a pending tenant.
export async function provisionTenant(args: ProvisionTenantArgs): Promise<Tenant> {
  authorize(args.actor, 'create_tenant');
  const tenant = await createTenant({
    name: args.name,
    ...(args.timezone !== undefined ? { timezone: args.timezone } : {}),
    status: 'pending',
    provisioningState: 'unprovisioned',
  });
  logger.info(
    { tenantId: tenant.id, actor: args.actor.id, actorKind: args.actor.kind },
    'provisioning-service: created pending tenant',
  );
  return tenant;
}

// ─── Number provisioning (wraps F-007) ────────────────────────────────────

export interface ProvisionTenantNumberArgs {
  readonly actor: LifecycleActor;
  readonly tenantId: TenantId;
  readonly baseUrl?: string;
  readonly areaCode?: string;
  // Injectable for tests; defaults to the real REST client built from env.
  readonly client?: TelnyxProvisioningClient;
  readonly signet?: SignetClient;
}

// Drive the F-007 idempotent Telnyx number provisioning, wrapping it in the
// lifecycle state machine: provisioning_state unprovisioned/failed → provisioning
// → ready (on success) | failed (on error). Authority: self_serve + tenant_owner
// may drive their own provisioning; platform_admin may drive any. The F-007
// flow itself is idempotent (operation_manifest + check-then-order), so a
// re-run never orders a second number.
export async function provisionTenantNumberForLifecycle(
  args: ProvisionTenantNumberArgs,
): Promise<{ tenant: Tenant; phoneNumber: string; alreadyProvisioned: boolean }> {
  // The caller drives provisioning; authorize them for the →provisioning
  // transition only. The privileged →ready transition below is performed by
  // the SERVICE after real evidence (number ordered + assigned), never granted
  // to the caller. C-provisioning-authority.
  authorize(args.actor, 'set_provisioning_state', args.tenantId, 'provisioning');

  const env = loadEnv();
  const signet = args.signet ?? getSignet();
  const client =
    args.client ?? new RestTelnyxProvisioningClient({ apiKey: env.TELNYX_REEVE_API_KEY ?? '' });
  const baseUrl = args.baseUrl ?? env.REEVE_BASE_URL;

  // Mark provisioning in flight (idempotent: ready→provisioning and
  // unprovisioned→provisioning are both legal; a re-run from 'ready' just
  // re-confirms).
  await transitionProvisioningState(args.tenantId, 'provisioning', {
    actor: args.actor.id,
    reason: 'number provisioning started',
  });

  try {
    const result = await provisionTenantNumber({
      tenantId: args.tenantId,
      baseUrl,
      ...(args.areaCode !== undefined ? { areaCode: args.areaCode } : {}),
      client,
      signet,
    });
    // EVIDENCE-bearing 'ready' (C-provisioning-authority): the number is now
    // actually provisioned + assigned, so the SERVICE marks ready — recorded
    // under a service marker (not the caller's id) so the audit trail shows
    // 'ready' was earned via the provisioning path, never self-granted.
    const transition = await transitionProvisioningState(args.tenantId, 'ready', {
      actor: `service:provisioning:${args.actor.id}`,
      reason: result.alreadyProvisioned ? 'number already provisioned' : 'number provisioned',
    });
    return {
      tenant: transition.tenant,
      phoneNumber: result.phoneNumber,
      alreadyProvisioned: result.alreadyProvisioned,
    };
  } catch (err) {
    // Mark failed so the tenant is honestly un-wired and the operator/admin
    // can retry. The F-007 ProvisioningInFlightError (claim lost to a
    // concurrent run) is NOT a real failure — leave the state as provisioning
    // and rethrow so the caller can retry once the owner finishes.
    if (err instanceof Error && err.name === 'ProvisioningInFlightError') {
      throw err;
    }
    await transitionProvisioningState(args.tenantId, 'failed', {
      actor: args.actor.id,
      reason: `provisioning failed: ${err instanceof Error ? err.message : String(err)}`,
    });
    throw err;
  }
}

// ─── Activate / suspend / resume / archive ────────────────────────────────

export interface LifecycleOpArgs {
  readonly actor: LifecycleActor;
  readonly tenantId: TenantId;
  readonly reason?: string;
}

// pending → active. The GATED promotion: platform-admin only (self-serve and
// tenant-owner are explicitly denied by the authority model). Activating a
// tenant whose machinery isn't ready is allowed at the status layer, but the
// per-tenant effective_external_authority gate still blocks external actions
// until provisioning_state==ready — so a prematurely-activated tenant is
// active-but-inert rather than active-and-shipping-into-the-void.
export async function activateTenant(args: LifecycleOpArgs): Promise<TransitionResult> {
  authorize(args.actor, 'activate_tenant', args.tenantId);
  return transitionStatus(args.tenantId, 'active', {
    actor: args.actor.id,
    ...(args.reason !== undefined ? { reason: args.reason } : {}),
  });
}

export async function suspendTenant(args: LifecycleOpArgs): Promise<TransitionResult> {
  authorize(args.actor, 'suspend_tenant', args.tenantId);
  return transitionStatus(args.tenantId, 'suspended', {
    actor: args.actor.id,
    ...(args.reason !== undefined ? { reason: args.reason } : {}),
  });
}

export async function resumeTenant(args: LifecycleOpArgs): Promise<TransitionResult> {
  authorize(args.actor, 'resume_tenant', args.tenantId);
  return transitionStatus(args.tenantId, 'active', {
    actor: args.actor.id,
    ...(args.reason !== undefined ? { reason: args.reason } : {}),
  });
}

export async function archiveTenant(args: LifecycleOpArgs): Promise<TransitionResult> {
  authorize(args.actor, 'archive_tenant', args.tenantId);
  return transitionStatus(args.tenantId, 'archived', {
    actor: args.actor.id,
    ...(args.reason !== undefined ? { reason: args.reason } : {}),
  });
}

// ─── Setters for the other state machines ─────────────────────────────────

export interface SetBillingStateArgs extends LifecycleOpArgs {
  readonly billingState: BillingState;
}

// STUB driver: the real Stripe webhook slice will call this on a webhook. For
// now it's a platform-admin-settable column with an audited transition.
export async function setBillingState(args: SetBillingStateArgs): Promise<TransitionResult> {
  authorize(args.actor, 'set_billing_state', args.tenantId);
  return transitionBillingState(args.tenantId, args.billingState, {
    actor: args.actor.id,
    ...(args.reason !== undefined ? { reason: args.reason } : {}),
  });
}

export interface SetProvisioningStateArgs extends LifecycleOpArgs {
  readonly provisioningState: ProvisioningState;
}

export async function setProvisioningState(
  args: SetProvisioningStateArgs,
): Promise<TransitionResult> {
  // Forward the desired state so the authority gate can refuse a non-platform
  // actor's direct →ready (C-provisioning-authority).
  authorize(args.actor, 'set_provisioning_state', args.tenantId, args.provisioningState);
  return transitionProvisioningState(args.tenantId, args.provisioningState, {
    actor: args.actor.id,
    ...(args.reason !== undefined ? { reason: args.reason } : {}),
  });
}

export interface SetSecurityStateArgs extends LifecycleOpArgs {
  readonly securityState: SecurityState;
}

export async function setSecurityState(args: SetSecurityStateArgs): Promise<TransitionResult> {
  authorize(args.actor, 'set_security_state', args.tenantId);
  return transitionSecurityState(args.tenantId, args.securityState, {
    actor: args.actor.id,
    ...(args.reason !== undefined ? { reason: args.reason } : {}),
  });
}

// ─── effective_external_authority (I/O-aware composition) ──────────────────

export interface TenantExternalAuthority {
  readonly allowed: boolean;
  readonly reason?: string;
  readonly detail: string;
}

// Compose the per-tenant lifecycle dimensions with the per-SYSTEM F-008
// degraded-mode gate into a single decision: may this tenant take external
// actions right now? Reads the tenant snapshot (RLS) + getSystemMode(), then
// delegates to the pure domain composition. The shipper consults this per
// action, ON TOP OF enforceSystemModeShipGate.
export async function effectiveExternalAuthorityForTenant(
  tenantId: TenantId,
): Promise<TenantExternalAuthority> {
  const tenant = await getTenantById(tenantId);
  if (!tenant) {
    return {
      allowed: false,
      reason: 'status_not_active',
      detail: `tenant ${tenantId} not found`,
    };
  }
  const systemMode = await getSystemMode();
  const decision = effectiveExternalAuthority({
    tenant: {
      status: tenant.status,
      provisioningState: tenant.provisioningState,
      billingState: tenant.billingState,
      securityState: tenant.securityState,
    },
    system: systemSafetyFromMode(systemMode),
  });
  return {
    allowed: decision.allowed,
    ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
    detail: decision.detail,
  };
}
