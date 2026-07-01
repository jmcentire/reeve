// Distinct denial-receipt taxonomy (GAP-F-016).
//
// Before this, every ship-time denial — a revoked Signet capability, a
// tenant-policy violation, a malformed/unknown policy, an RLS rejection —
// landed in the audit log as a GENERIC `action_failed` event, and the
// structured policyViolations were discarded at the call sites. A reviewer
// auditing a near-miss containment event could not tell a benign
// "payload was malformed" from a "credential was revoked at the
// external-mutation boundary" from a "cross-tenant write was blocked by
// RLS". This module gives each denial class a DISTINCT, queryable event
// type and a stable reason-code enum, and defines the structured payload a
// reviewer needs (policy-snapshot hash + the violation list on policy
// denials; attempted tenant/actor/table on an RLS/policy SQLSTATE).
//
// This EXTENDS the F-002 taxonomy (the existing `action_ship_blocked`
// event for the ship-time DECISION gate); it does not duplicate it. The
// decision gate keeps emitting `action_ship_blocked`; the new event types
// below cover the capability / policy-unavailable / RLS-violation classes
// the decision gate's single event could not distinguish.

// ── Event types ────────────────────────────────────────────────────────
//
// The canonical event-type names live in domain/security-events.ts (pure,
// so both this module and persistence/ can name them). Re-exported here as
// the hypervisor's denial-receipt surface.
//
// All denial receipts share the property that NO side effect shipped:
// they carry no `shipped_at` (they are not `action_shipped`), and they are
// emitted strictly before any vendor adapter is touched (capability /
// policy gates) or on a DB-level rejection (RLS).
//
//   CAPABILITY_DENIED_EVENT — Signet capability hard-gate rejection at
//     preflight/ship time. Distinct from `action_failed` (a vendor/runtime
//     error AFTER the gate passed) and from `action_ship_blocked` (the
//     F-002 decision gate's phase/class/policy verdict).
//   POLICY_DENIED_EVENT — a tenant-policy denial; carries the structured
//     violation list AND the policy-snapshot hash (reproducible, tamper-
//     evident).
//   POLICY_UNAVAILABLE_EVENT — the policy store could not be consulted
//     cleanly, or an active enabled policy referenced an unknown/malformed
//     key. Verdict UNAVAILABLE → queue for human review (fail-closed).
//   TENANT_ISOLATION_VIOLATION_EVENT — a DB-level RLS/policy SQLSTATE
//     rejection; tamper-evident record of the attempted tenant/actor/table.
export {
  CAPABILITY_DENIED_EVENT,
  isTenantIsolationSqlState,
  POLICY_DENIED_EVENT,
  POLICY_UNAVAILABLE_EVENT,
  type SecurityEventType as DenialReceiptEventType,
  type SecuritySqlstate,
  TENANT_AUTHORITY_DENIED_EVENT,
  TENANT_ISOLATION_SQLSTATES,
  TENANT_ISOLATION_VIOLATION_EVENT,
  UNSUPPORTED_ACTION_TYPE_EVENT,
} from '../domain/security-events.js';

// ── Reason-code enum ───────────────────────────────────────────────────
//
// Stable machine-readable codes carried on the receipt payload's
// `reason_code` field. Human-readable prose stays in `reason`; the code is
// what dashboards/alerts key off.
export type PolicyUnavailableReason =
  // listTenantPolicies threw / the read did not complete cleanly.
  | 'policy_store_read_failed'
  // An active enabled policy referenced a key with no registered SCHEMA
  // (unknown to this build). Fail-closed: queue, do not silently ignore.
  | 'unknown_policy_key'
  // An active enabled policy key has a registered schema but NO registered
  // enforcement rule (GAP-5 / SEQ11 registry split): the schema registry
  // and the rule registry diverged, so the key is 'known' and schema-valid
  // yet would no-op at applyRule (returns null → fail-open). Fail-closed:
  // an un-enforceable brake must never let its guarded action ship.
  | 'policy_rule_unavailable'
  // A policy value failed its per-key schema at enforcement time (should
  // be caught at write time by F-013, but enforcement re-checks
  // defensively in case a row predates the write-time guard).
  | 'malformed_policy_value';

// ── Policy-snapshot hash ───────────────────────────────────────────────
//
// A deterministic hash of the policy set a denial was computed against.
// Persisted on POLICY_DENIED receipts so the exact policy configuration
// that produced the denial is recoverable and tamper-evident: if someone
// later edits/deletes the policy rows, the recorded hash no longer matches
// a recomputation, surfacing the discrepancy. Pure (no I/O) so it lives in
// the hypervisor with the rest of the decision logic.
import { createHash } from 'node:crypto';

export interface PolicySnapshotEntry {
  readonly key: string;
  readonly value: Readonly<Record<string, unknown>>;
}

// Canonical JSON (sorted keys, sorted entries) → sha256. Stable across
// row ordering and object-key ordering so the same logical policy set
// always hashes identically.
export function policySnapshotHash(entries: readonly PolicySnapshotEntry[]): string {
  const canonical = entries
    .map((e) => ({ key: e.key, value: canonicalize(e.value) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(obj).sort()) {
    out[k] = canonicalize(obj[k]);
  }
  return out;
}
