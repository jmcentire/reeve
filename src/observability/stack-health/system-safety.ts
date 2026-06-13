// Bridge between the F-008 degraded-mode read (SystemModeRead) and the pure
// domain SystemSafetyInput the tenant authority composition consumes.
//
// This is the SINGLE place the "which degraded modes forbid external
// mutation" rule is expressed for the per-tenant authority path, so it cannot
// drift from the shipper's enforceSystemModeShipGate. Both encode the same
// invariant: external mutation is blocked under emergency-readonly,
// manual-only, or a stale aggregator singleton; permitted under
// safe / baton-paused / audit-degraded / classification-fail-closed.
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
  if (read.stale) return false;
  return !(read.mode === 'emergency-readonly' || read.mode === 'manual-only');
}

export function systemSafetyFromMode(read: SystemModeRead): SystemSafetyInput {
  return {
    externalMutationAllowed: externalMutationAllowedForMode(read),
    mode: read.mode,
    stale: read.stale,
  };
}
