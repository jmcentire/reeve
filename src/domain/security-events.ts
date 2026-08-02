// Security / denial event-type names + the tenant-isolation SQLSTATE set
// (GAP-F-016). Pure data, in domain/ so BOTH the hypervisor (app-level
// denial receipts) and persistence (DB-level RLS/SQLSTATE receipt) can name
// the same canonical event types without crossing a module boundary
// (persistence may import domain/, not hypervisor/).

// No side effect shipped for any of these — they carry no shipped_at.

// Signet capability hard-gate rejection at preflight/ship time.
export const CAPABILITY_DENIED_EVENT = 'security.capability_denied' as const;

// Permission-evaluation receipt at the proposal and ship boundaries. Unlike
// CAPABILITY_DENIED_EVENT, this records BOTH allow and deny outcomes and binds
// the decision to the exact action payload plus the capability metadata used.
// It never claims that an external dispatch occurred.
export const AUTHORITY_RECEIPT_EVENT = 'security.authority_receipt' as const;

// Tenant-policy denial (carries the structured violation list + snapshot hash).
export const POLICY_DENIED_EVENT = 'security.policy_denied' as const;

// Policy verdict UNAVAILABLE (store read failed, or active policy unknown/
// malformed) — the action queued for human review (fail-closed).
export const POLICY_UNAVAILABLE_EVENT = 'security.policy_unavailable' as const;

// DB-level tenant-isolation rejection: an RLS policy violation, the
// fail-closed app_current_tenant_id() guard, or a WITH CHECK/constraint
// rejection on a tenant-scoped write. Tamper-evident: records the attempted
// tenant/actor/table so a cross-tenant probe is visible in the audit chain
// even though the write itself was refused.
export const TENANT_ISOLATION_VIOLATION_EVENT = 'security.tenant_isolation_violation' as const;

// Per-TENANT authority denial in the outbound shipper: the tenant's
// effective_external_authority is denied (status != active / provisioning
// not ready / billing blocked / security unhealthy). No side effect shipped
// — the action is held (human-approved) or requeued (auto-shipped).
export const TENANT_AUTHORITY_DENIED_EVENT = 'security.tenant_authority_denied' as const;

// Outbound shipper configuration fault: an approved action reached ship
// time but no handler is registered for its action_type. This is not a
// policy denial; it is a missing wiring / deployment invariant violation.
export const UNSUPPORTED_ACTION_TYPE_EVENT = 'security.unsupported_action_type' as const;

export type SecurityEventType =
  | typeof AUTHORITY_RECEIPT_EVENT
  | typeof CAPABILITY_DENIED_EVENT
  | typeof POLICY_DENIED_EVENT
  | typeof POLICY_UNAVAILABLE_EVENT
  | typeof TENANT_ISOLATION_VIOLATION_EVENT
  | typeof TENANT_AUTHORITY_DENIED_EVENT
  | typeof UNSUPPORTED_ACTION_TYPE_EVENT;

// SQLSTATEs that indicate a tenant-isolation / policy DB rejection worth a
// tamper-evident security receipt:
//   42501 — RLS row-security policy violation
//   P0001 — app_current_tenant_id() fail-closed guard (tenant context unset)
//   23514 — check_violation (WITH CHECK / CHECK constraint)
export type SecuritySqlstate = '42501' | 'P0001' | '23514';

export const TENANT_ISOLATION_SQLSTATES: readonly string[] = ['42501', 'P0001', '23514'];

export function isTenantIsolationSqlState(code: string | undefined): boolean {
  return code !== undefined && TENANT_ISOLATION_SQLSTATES.includes(code);
}
