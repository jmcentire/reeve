// Bridge between the F-008 degraded-mode read (SystemModeRead) and the pure
// domain SystemSafetyInput the tenant authority composition consumes.
//
// This is the SINGLE place the "which degraded modes forbid external
// mutation" rule is expressed for the per-tenant authority path, so it cannot
// drift from the shipper's enforceSystemModeShipGate. This per-TENANT gate is
// action-agnostic, so post-F-008 it encodes ONLY the TOTAL blocks: external
// mutation is blocked under emergency-readonly or a stale aggregator singleton.
// The finer-grained per-ACTION F-008 matrix (hypervisor/degraded-mode-gate.ts)
// handles manual-only (constrains autonomy) and audit-degraded (gates
// audit-requiring actions) at the shipper, where the action type + provenance
// are known.
//
// (classification-fail-closed routes AUTO-shipped actions to human review via
// the decision gate, but does not blanket-block a human-approved action with a
// valid capability — matching enforceSystemModeShipGate, which does not block
// it at the shipper either. The per-tenant gate mirrors that: it is a tenant
// authority dimension, not a re-implementation of the per-action decision
// gate.)

import type { SystemSafetyInput } from '../../domain/tenant-lifecycle.js';
import type { SystemModeRead } from './types.js';

export function externalMutationAllowedForMode(read: {
  readonly mode: SystemModeRead['mode'];
  readonly stale: boolean;
}): boolean {
  // F-008 (83c2f89aff5d): manual-only is NOT a total block — it constrains
  // autonomy, and the per-ACTION ship gate (degradedModeGate) defers autonomous
  // ships while letting operator-approved actions through. Blanket-blocking
  // manual-only here would wrongly deny human-directed sends (the incident-
  // communication path Jeremy flagged). Only emergency-readonly + stale are
  // action-agnostic total blocks.
  if (read.stale) return false;
  return read.mode !== 'emergency-readonly';
}

export function systemSafetyFromMode(read: SystemModeRead): SystemSafetyInput {
  return {
    externalMutationAllowed: externalMutationAllowedForMode(read),
    mode: read.mode,
    stale: read.stale,
  };
}
