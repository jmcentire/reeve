// Tenant lifecycle — the SaaS provisioning core. Pure domain logic: the
// legal-transition graphs for the four orthogonal lifecycle dimensions, the
// actor authority model, and the composition that decides whether a tenant
// MAY take external actions.
//
// Four ORTHOGONAL state machines, NOT one overloaded enum. Each answers a
// different question:
//
//   status            — the coarse business-relationship state the operator
//                        and platform-admin reason about (pending → active,
//                        active ↔ suspended, any → archived). Already exists
//                        on the tenants table from sprint 1.
//   provisioning_state— "is the tenant's machinery wired" (number ordered,
//                        webhooks set, capabilities present). Driven by the
//                        F-007 number provisioning + onboarding.
//   billing_state     — "is the tenant paying / in good financial standing".
//                        STUB in this slice: a settable column the real
//                        Stripe-Billing webhook slice will drive. The values
//                        mirror Stripe subscription statuses.
//   security_state    — "are the tenant's credentials/keys healthy". keys_missing
//                        when required vault credentials are absent; suspended
//                        when a security incident froze the tenant.
//
// effective_external_authority composes all four (plus the per-SYSTEM
// degraded-mode gate, F-008, injected by the caller) into a single decision:
// may THIS tenant take external actions right now? This is the per-TENANT
// authority dimension that sits ON TOP of the per-system system_mode
// dimension.
//
// No I/O, no vendor SDKs. State lives in Postgres; the transition functions
// (persistence/tenant-lifecycle.ts) call these pure helpers to validate a
// transition before writing + auditing it.

import type { BillingState, ProvisioningState, SecurityState, TenantStatus } from './types.js';

export type { BillingState, ProvisioningState, SecurityState } from './types.js';

// ─── Provisioning state ──────────────────────────────────────────────────

// "Is the tenant's external machinery wired?"
//   unprovisioned — nothing ordered yet (a fresh pending tenant)
//   provisioning  — provisioning in flight (F-007 number order claimed)
//   ready         — wired and able to send/receive
//   failed        — provisioning errored and needs human attention

export const PROVISIONING_STATES: readonly ProvisioningState[] = [
  'unprovisioned',
  'provisioning',
  'ready',
  'failed',
] as const;

// ─── Billing state (STUB) ──────────────────────────────────────────────────

// "Is the tenant in good financial standing?" STUB in this slice — a settable
// column with no Stripe wiring yet. Values mirror Stripe subscription
// statuses so the real Stripe webhook slice can map 1:1 without a schema change.
//   none      — no billing relationship yet (pre-trial / self-serve signup)
//   trialing  — in a trial window; external actions allowed
//   active    — paying; external actions allowed
//   past_due  — payment failed; external actions BLOCKED until resolved
//   canceled  — subscription ended; external actions BLOCKED

export const BILLING_STATES: readonly BillingState[] = [
  'none',
  'trialing',
  'active',
  'past_due',
  'canceled',
] as const;

// Billing states that PERMIT external action. The authority composition
// requires the tenant to be in one of these. (none/past_due/canceled block.)
const BILLING_PERMITS_EXTERNAL: ReadonlySet<BillingState> = new Set<BillingState>([
  'trialing',
  'active',
]);

// ─── Security state ──────────────────────────────────────────────────────

// "Are the tenant's credentials healthy?"
//   healthy      — required vault credentials present and not flagged
//   keys_missing — a required credential is absent (e.g. vault sender_number
//                  or oauth token gone); external sends must not proceed
//   suspended    — a security incident froze the tenant; hard block

export const SECURITY_STATES: readonly SecurityState[] = [
  'healthy',
  'keys_missing',
  'suspended',
] as const;

// ─── Actor model ────────────────────────────────────────────────────────

// WHO is requesting a lifecycle operation. Authority lives in the service,
// never UI-only — every provisioning-service function takes an explicit
// LifecycleActor and the service authorizes against it.
//
//   platform_admin — the founder / platform operator. May create, suspend,
//                    resume, archive ANY tenant; may set any state.
//   tenant_owner   — an owner principal of a SPECIFIC tenant. May configure
//                    their OWN tenant (rename, drive provisioning) but cannot
//                    suspend/archive it or another tenant.
//   self_serve     — an unauthenticated/self-signup actor. May ONLY create a
//                    PENDING tenant and drive their own onboarding. CANNOT
//                    self-activate — activation requires the gates + an admin.
export type LifecycleActorKind = 'platform_admin' | 'tenant_owner' | 'self_serve';

export interface LifecycleActor {
  readonly kind: LifecycleActorKind;
  // Identifier for the audit trail: an operator id, an admin username, or a
  // self-serve session marker. Always recorded on the emitted event.
  readonly id: string;
  // For tenant_owner: the tenant they own (authority is scoped to it). Unset
  // for platform_admin (any tenant) and self_serve (no existing tenant).
  readonly tenantId?: string;
}

// ─── Legal-transition graphs ────────────────────────────────────────────

// status: pending → active, active ↔ suspended, any → archived. A
// self-transition (X → X) is always legal and idempotent (the transition
// functions short-circuit it as a no-op without re-auditing).
const STATUS_TRANSITIONS: Readonly<Record<TenantStatus, readonly TenantStatus[]>> = {
  pending: ['active', 'archived'],
  active: ['suspended', 'archived'],
  suspended: ['active', 'archived'],
  // archived is terminal — no transitions out.
  archived: [],
};

const PROVISIONING_TRANSITIONS: Readonly<Record<ProvisioningState, readonly ProvisioningState[]>> =
  {
    unprovisioned: ['provisioning'],
    // provisioning can succeed (ready), fail (failed), or be re-driven.
    provisioning: ['ready', 'failed'],
    // a ready tenant can lose its wiring (e.g. number released) → back to
    // unprovisioned to re-provision; or a later provisioning run.
    ready: ['provisioning', 'unprovisioned'],
    // a failed provisioning run is retried.
    failed: ['provisioning', 'unprovisioned'],
  };

const SECURITY_TRANSITIONS: Readonly<Record<SecurityState, readonly SecurityState[]>> = {
  healthy: ['keys_missing', 'suspended'],
  keys_missing: ['healthy', 'suspended'],
  // a security-suspended tenant can only be cleared back to healthy
  // (re-credentialed) by an admin.
  suspended: ['healthy'],
};

// billing_state is a STUB: the real Stripe webhook slice owns its transition
// semantics. For now ANY billing transition is legal (it's a settable column
// the next slice drives); the value still must be a valid BillingState. We
// keep the map for symmetry + future tightening.
const BILLING_TRANSITIONS: Readonly<Record<BillingState, readonly BillingState[]>> = {
  none: ['trialing', 'active', 'past_due', 'canceled'],
  trialing: ['active', 'past_due', 'canceled', 'none'],
  active: ['past_due', 'canceled', 'trialing', 'none'],
  past_due: ['active', 'canceled', 'trialing', 'none'],
  canceled: ['active', 'trialing', 'past_due', 'none'],
};

// ─── Transition validation ──────────────────────────────────────────────

// Thrown when a caller asks for a transition the graph forbids. Typed so the
// service + CLI surface a clear message rather than a generic write failure.
export class IllegalLifecycleTransitionError extends Error {
  constructor(
    readonly dimension: 'status' | 'provisioning_state' | 'billing_state' | 'security_state',
    readonly from: string,
    readonly to: string,
  ) {
    super(`illegal ${dimension} transition: ${from} → ${to}`);
    this.name = 'IllegalLifecycleTransitionError';
  }
}

// A transition is legal if it is in the dimension's adjacency list OR it is a
// self-transition (idempotent re-apply). Pure predicate; the *_assert helpers
// throw the typed error so the caller doesn't have to.
export function isLegalStatusTransition(from: TenantStatus, to: TenantStatus): boolean {
  return from === to || STATUS_TRANSITIONS[from].includes(to);
}

export function isLegalProvisioningTransition(
  from: ProvisioningState,
  to: ProvisioningState,
): boolean {
  return from === to || PROVISIONING_TRANSITIONS[from].includes(to);
}

export function isLegalSecurityTransition(from: SecurityState, to: SecurityState): boolean {
  return from === to || SECURITY_TRANSITIONS[from].includes(to);
}

export function isLegalBillingTransition(from: BillingState, to: BillingState): boolean {
  return from === to || BILLING_TRANSITIONS[from].includes(to);
}

export function assertLegalStatusTransition(from: TenantStatus, to: TenantStatus): void {
  if (!isLegalStatusTransition(from, to)) {
    throw new IllegalLifecycleTransitionError('status', from, to);
  }
}

export function assertLegalProvisioningTransition(
  from: ProvisioningState,
  to: ProvisioningState,
): void {
  if (!isLegalProvisioningTransition(from, to)) {
    throw new IllegalLifecycleTransitionError('provisioning_state', from, to);
  }
}

export function assertLegalSecurityTransition(from: SecurityState, to: SecurityState): void {
  if (!isLegalSecurityTransition(from, to)) {
    throw new IllegalLifecycleTransitionError('security_state', from, to);
  }
}

export function assertLegalBillingTransition(from: BillingState, to: BillingState): void {
  if (!isLegalBillingTransition(from, to)) {
    throw new IllegalLifecycleTransitionError('billing_state', from, to);
  }
}

// Parse helpers for the CLI + persistence row mapping. Return null on an
// unknown value so the caller fails closed rather than coercing.
export function parseProvisioningState(value: unknown): ProvisioningState | null {
  return typeof value === 'string' && (PROVISIONING_STATES as readonly string[]).includes(value)
    ? (value as ProvisioningState)
    : null;
}

export function parseBillingState(value: unknown): BillingState | null {
  return typeof value === 'string' && (BILLING_STATES as readonly string[]).includes(value)
    ? (value as BillingState)
    : null;
}

export function parseSecurityState(value: unknown): SecurityState | null {
  return typeof value === 'string' && (SECURITY_STATES as readonly string[]).includes(value)
    ? (value as SecurityState)
    : null;
}

// ─── Actor authority model ──────────────────────────────────────────────

// The lifecycle operations an actor can be authorized for. These map 1:1 to
// the provisioning-service functions.
export type LifecycleOperation =
  | 'create_tenant' // mint a new tenant (pending)
  | 'activate_tenant' // pending → active (the gated promotion)
  | 'suspend_tenant'
  | 'resume_tenant'
  | 'archive_tenant'
  | 'set_billing_state'
  | 'set_provisioning_state'
  | 'set_security_state'
  | 'configure_tenant'; // owner self-service config (rename, drive onboarding)

export interface AuthorityCheck {
  readonly allowed: boolean;
  readonly reason: string;
}

// Decide whether an actor may perform an operation against a target tenant.
// Pure. The service calls this BEFORE any write; UI never substitutes for it.
//
//   platform_admin — may do anything to any tenant (incl. a break-glass manual
//                    provisioning_state='ready' override).
//   tenant_owner   — may configure + drive provisioning of their OWN tenant
//                    only (unprovisioned→provisioning, →failed). May NOT mark
//                    provisioning_state='ready' (not self-grantable), activate,
//                    suspend, archive, or set billing/security state.
//   self_serve     — may create a (pending) tenant and drive its OWN
//                    onboarding/provisioning. MUST be server-bound to exactly
//                    that one tenant (actor.tenantId, derived from the session,
//                    never a client field) for any tenant-scoped op. May NOT
//                    mark 'ready', activate, suspend, archive, or set billing/
//                    security state.
//
// C-provisioning-authority: provisioning_state='ready' is the bit that lets a
// tenant contribute to effective_external_authority, so it is NOT self-grantable
// by a tenant-side actor. It is reachable only via platform_admin or the
// evidence-bearing service path (provisionTenantNumberForLifecycle, which orders
// the number BEFORE marking ready). The service ALWAYS forwards
// desiredProvisioningState for set_provisioning_state so this gate can fire.
export function authorizeLifecycleOperation(args: {
  readonly actor: LifecycleActor;
  readonly operation: LifecycleOperation;
  // The tenant the operation targets. Absent only for create_tenant.
  readonly targetTenantId?: string;
  // For set_provisioning_state: the state being transitioned TO. The 'ready'
  // transition is privileged (see C-provisioning-authority above). When the
  // caller omits it the 'ready' gate cannot fire — so the service layer ALWAYS
  // forwards it for set_provisioning_state.
  readonly desiredProvisioningState?: ProvisioningState;
}): AuthorityCheck {
  const { actor, operation, targetTenantId, desiredProvisioningState } = args;

  // Fail-closed boundary: every operation except create_tenant acts ON a
  // specific tenant. A missing target is denied here at the authz boundary
  // — for ALL actors, platform_admin included — rather than relying on a
  // downstream persistence error to catch it.
  if (operation !== 'create_tenant' && targetTenantId === undefined) {
    return { allowed: false, reason: `${operation} requires a targetTenantId` };
  }

  if (actor.kind === 'platform_admin') {
    return { allowed: true, reason: 'platform_admin: full lifecycle authority' };
  }

  // Operations only the platform admin may perform, regardless of tenant.
  const adminOnly: ReadonlySet<LifecycleOperation> = new Set<LifecycleOperation>([
    'activate_tenant',
    'suspend_tenant',
    'resume_tenant',
    'archive_tenant',
    'set_billing_state',
    'set_security_state',
  ]);
  if (adminOnly.has(operation)) {
    return {
      allowed: false,
      reason: `${actor.kind} may not ${operation}: platform-admin authority required (gated promotion / platform control)`,
    };
  }

  // C-provisioning-authority: 'ready' is never self-grantable by a tenant-side
  // actor (self_serve or tenant_owner). platform_admin is handled above
  // (break-glass); the evidence-bearing service path marks ready WITHOUT the
  // generic set_provisioning_state operation. A tenant-side actor may drive
  // unprovisioned→provisioning / →failed, but a direct →ready is refused.
  if (operation === 'set_provisioning_state' && desiredProvisioningState === 'ready') {
    return {
      allowed: false,
      reason: `${actor.kind} may not set provisioning_state='ready' directly: ready requires platform authority or the evidence-bearing provisioning path`,
    };
  }

  if (actor.kind === 'tenant_owner') {
    // Owner authority is scoped to their own tenant.
    if (operation === 'create_tenant') {
      // An owner principal is, by definition, already attached to a tenant;
      // minting a NEW tenant is a platform / self-serve action.
      return {
        allowed: false,
        reason: 'tenant_owner may not create_tenant: creation is platform-admin or self-serve',
      };
    }
    if (actor.tenantId === undefined) {
      return { allowed: false, reason: 'tenant_owner actor missing tenantId scope' };
    }
    if (targetTenantId !== undefined && targetTenantId !== actor.tenantId) {
      return {
        allowed: false,
        reason: 'tenant_owner may only act on their own tenant',
      };
    }
    // configure_tenant + set_provisioning_state (non-ready) on their own
    // tenant: allowed (an owner drives their own onboarding/provisioning).
    return { allowed: true, reason: 'tenant_owner: scoped to own tenant' };
  }

  // self_serve: may create a (pending) tenant and drive its OWN onboarding.
  if (operation === 'create_tenant') {
    return { allowed: true, reason: 'self_serve: may create a pending tenant' };
  }
  if (operation === 'configure_tenant' || operation === 'set_provisioning_state') {
    // Server-bound to exactly one tenant: a tenant-scoped self_serve op
    // requires the actor to carry the bound tenantId (the web layer derives it
    // from the session, never a client field) and to target that same tenant.
    if (actor.tenantId === undefined) {
      return {
        allowed: false,
        reason:
          'self_serve actor not bound to a tenant: tenant-scoped operations require a server-bound tenantId',
      };
    }
    if (targetTenantId !== undefined && targetTenantId !== actor.tenantId) {
      return { allowed: false, reason: 'self_serve may only act on its own bound tenant' };
    }
    return {
      allowed: true,
      reason: 'self_serve: bound to own tenant; drives onboarding/provisioning',
    };
  }
  return {
    allowed: false,
    reason: `self_serve may not ${operation}: self-activation/platform control is forbidden`,
  };
}

// ─── effective_external_authority ────────────────────────────────────────

// The per-system degraded-mode signal (F-008), reduced to the single bit the
// per-tenant composition needs: may external mutation proceed system-wide
// right now? The caller (persistence/jobs) derives this from getSystemMode()
// — domain code stays pure and takes it as input rather than reaching for I/O.
export interface SystemSafetyInput {
  // True when the degraded-mode machine permits external mutation (mode is
  // safe/baton-paused/audit-degraded and not stale). False under
  // emergency-readonly / manual-only / stale.
  readonly externalMutationAllowed: boolean;
  // Carried through for the receipt so a denied tenant action records WHICH
  // system mode (or 'safe') was in effect.
  readonly mode: string;
  readonly stale: boolean;
}

export interface TenantLifecycleSnapshot {
  readonly status: TenantStatus;
  readonly provisioningState: ProvisioningState;
  readonly billingState: BillingState;
  readonly securityState: SecurityState;
}

// Machine-readable reason a tenant was denied external authority. Each maps
// to exactly one failing dimension so the receipt + operator UI can explain
// the block precisely.
export type ExternalAuthorityDenialReason =
  | 'status_not_active'
  | 'not_provisioned'
  | 'billing_blocked'
  | 'security_unhealthy'
  | 'system_degraded';

export interface ExternalAuthorityDecision {
  readonly allowed: boolean;
  // Present only when denied; the first failing dimension (checked in a
  // stable order so the reason is deterministic).
  readonly reason?: ExternalAuthorityDenialReason;
  readonly detail: string;
}

// COMPOSE the per-tenant authority dimension with the per-system F-008 gate.
//
// A tenant may take external actions iff ALL hold:
//   status            == 'active'
//   provisioning_state== 'ready'
//   billing_state     ∈ {active, trialing}
//   security_state    == 'healthy'
//   system safety      nominal (F-008 externalMutationAllowed)
//
// The order is deliberate: tenant-intrinsic dimensions first (so a misconfigured
// tenant gets a tenant-specific reason even while the system is degraded),
// then the system gate last. This is the function the shipper consults per
// action, ON TOP OF the existing per-system enforceSystemModeShipGate.
export function effectiveExternalAuthority(args: {
  readonly tenant: TenantLifecycleSnapshot;
  readonly system: SystemSafetyInput;
}): ExternalAuthorityDecision {
  const { tenant, system } = args;

  if (tenant.status !== 'active') {
    return {
      allowed: false,
      reason: 'status_not_active',
      detail: `tenant status is '${tenant.status}', not 'active'`,
    };
  }
  if (tenant.provisioningState !== 'ready') {
    return {
      allowed: false,
      reason: 'not_provisioned',
      detail: `tenant provisioning_state is '${tenant.provisioningState}', not 'ready'`,
    };
  }
  if (!BILLING_PERMITS_EXTERNAL.has(tenant.billingState)) {
    return {
      allowed: false,
      reason: 'billing_blocked',
      detail: `tenant billing_state is '${tenant.billingState}', not in {active, trialing}`,
    };
  }
  if (tenant.securityState !== 'healthy') {
    return {
      allowed: false,
      reason: 'security_unhealthy',
      detail: `tenant security_state is '${tenant.securityState}', not 'healthy'`,
    };
  }
  if (!system.externalMutationAllowed) {
    return {
      allowed: false,
      reason: 'system_degraded',
      detail: `system degraded-mode gate denies external mutation (mode='${system.mode}'${system.stale ? ', stale' : ''})`,
    };
  }
  return { allowed: true, detail: 'tenant authorized for external actions' };
}
