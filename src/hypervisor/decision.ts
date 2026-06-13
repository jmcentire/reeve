// The hypervisor decision function. Pure: action proposal + phase +
// confidence + signet preflight result → ship | queue | reject + reason.
//
// Phase rules:
//   Phase 1 (drafting):    every action queues, regardless of class
//                          or confidence. The operator becomes the
//                          training signal.
//   Phase 2 (shadow):      ships, but the action is also surfaced for
//                          after-the-fact review. Phase 2 is not in
//                          v0; the rule lives here for completeness.
//   Phase 3 (autonomous):  routine ships unconditionally; standard
//                          ships if confidence ≥ threshold; sensitive
//                          and restricted always queue.
//
// Restricted actions never auto-ship even in Phase 3 — the explicit
// human gate is the point of the class.
//
// A failed Signet preflight short-circuits to 'reject' regardless of
// phase or class. Capability denial is a hard gate.
//
// `decide` is pure. `decideWithPolicies` is the I/O-aware wrapper that
// fetches active tenant policies and short-circuits to reject if any
// of them vote against the action. Application code calls
// decideWithPolicies; tests of pure logic call decide.

import type { TenantId } from '../domain/types.js';
import { getSystemMode } from '../observability/stack-health/index.js';
import type { DegradedMode } from '../observability/stack-health/types.js';
// SignetPreflight is defined in signet/ — the layering rules allow
// hypervisor → signet but not signet → hypervisor, so the canonical
// type lives in signet/interface.ts and is re-exported here for
// existing importers.
import type { SignetPreflight } from '../signet/interface.js';
import { meetsConfidenceThreshold } from './confidence.js';
import { type PolicyViolation, checkPolicies } from './policies.js';
import type { ReviewClass } from './review-classes.js';

export type { SignetPreflight };

export type Phase = 1 | 2 | 3;

export type Decision =
  | { readonly kind: 'ship'; readonly reason: string }
  | { readonly kind: 'queue'; readonly reason: string }
  | { readonly kind: 'reject'; readonly reason: string };

export interface DecisionInput {
  readonly actionType: string;
  readonly reviewClass: ReviewClass;
  readonly confidence: number; // [0, 1]
  readonly phase: Phase;
  readonly signetPreflight: SignetPreflight;
}

export function decide(input: DecisionInput): Decision {
  if (!input.signetPreflight.allowed) {
    return {
      kind: 'reject',
      reason: `signet denied: ${input.signetPreflight.reason ?? 'no reason given'}`,
    };
  }

  if (input.reviewClass === 'restricted') {
    return { kind: 'queue', reason: 'restricted class always requires human approval' };
  }

  if (input.phase === 1) {
    return { kind: 'queue', reason: 'phase 1: every action queues for operator review' };
  }

  if (input.phase === 2) {
    return {
      kind: 'ship',
      reason: 'phase 2: shadow mode — ships and surfaces for after-the-fact review',
    };
  }

  // Phase 3
  if (input.reviewClass === 'sensitive') {
    return { kind: 'queue', reason: 'sensitive class always requires review' };
  }

  if (input.reviewClass === 'routine') {
    return { kind: 'ship', reason: 'phase 3 + routine class: ships unconditionally' };
  }

  // standard
  if (meetsConfidenceThreshold('standard', input.confidence)) {
    return {
      kind: 'ship',
      reason: `phase 3 + standard class + confidence ${input.confidence.toFixed(2)} above threshold`,
    };
  }
  return {
    kind: 'queue',
    reason: `phase 3 + standard class + confidence ${input.confidence.toFixed(2)} below threshold`,
  };
}

// GAP-F-008: the degraded-mode state machine is LOAD-BEARING in the
// decision path. When the stack is unhealthy, the hypervisor removes its
// own authority to auto-ship rather than trusting a `decide()` verdict
// computed against signals (Signet preflight, policies) that may be
// derived from a dependency the aggregator just observed as down.
//
// Pure: maps a degraded mode (+ staleness) onto an optional FORCED
// decision that overrides whatever `decide()` would have returned. Null
// means the mode imposes no constraint and the normal decision stands.
//
//   stale                       → reject (singleton not refreshed inside
//                                 STALENESS_THRESHOLD_MS; the safety
//                                 machine itself may be blind — fail closed)
//   emergency-readonly          → reject (pg gone / global readonly; no
//                                 external mutation may proceed)
//   manual-only                 → queue (2+ critical components down;
//                                 every action goes to a human)
//   classification-fail-closed  → queue (ledger down; the field-level
//                                 classifier that gates sensitivity can't
//                                 be trusted, so don't auto-ship — defer
//                                 to human review)
//   safe / baton-paused / audit-degraded → null (no constraint; canary
//                                 promotion and audit lag don't change
//                                 whether THIS action is safe to ship)
export function systemModeOverride(args: {
  readonly mode: DegradedMode;
  readonly stale: boolean;
}): Decision | null {
  if (args.stale) {
    return {
      kind: 'reject',
      reason: 'system mode stale: degraded-mode aggregator has not refreshed; failing closed',
    };
  }
  switch (args.mode) {
    case 'emergency-readonly':
      return {
        kind: 'reject',
        reason: 'system mode emergency-readonly: external mutations blocked while in readonly',
      };
    case 'manual-only':
      return {
        kind: 'queue',
        reason:
          'system mode manual-only: multiple critical components down; routing to human review',
      };
    case 'classification-fail-closed':
      return {
        kind: 'queue',
        reason:
          'system mode classification-fail-closed: ledger unreachable; deferring to human review',
      };
    case 'safe':
    case 'baton-paused':
    case 'audit-degraded':
      return null;
  }
}

// I/O-aware wrapper around `decide`. Fetches active tenant policies
// for this action, short-circuits to reject if any vote against it,
// reads the degraded-mode state machine and forces queue/reject when
// the stack is unhealthy, otherwise delegates to the pure decision
// function.
export interface DecideWithPoliciesInput extends DecisionInput {
  readonly tenantId: TenantId;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface DecideWithPoliciesResult {
  readonly decision: Decision;
  readonly policyViolations: readonly PolicyViolation[];
}

export async function decideWithPolicies(
  input: DecideWithPoliciesInput,
): Promise<DecideWithPoliciesResult> {
  const violations = await checkPolicies({
    tenantId: input.tenantId,
    actionType: input.actionType,
    payload: input.payload,
  });
  if (violations.length > 0) {
    const reason = violations.map((v) => `${v.policyKey}: ${v.reason}`).join('; ');
    return {
      decision: { kind: 'reject', reason: `policy denied — ${reason}` },
      policyViolations: violations,
    };
  }

  // GAP-F-008: a failed Signet preflight is the only thing that REJECTS
  // ahead of the degraded-mode gate (a denied capability never ships,
  // even in a healthy stack). For everything else, the degraded-mode
  // override takes precedence over the normal `decide()` verdict: a
  // 'ship' the stack-state forbids must not slip through.
  const baseDecision = decide(input);
  if (baseDecision.kind === 'reject') {
    return { decision: baseDecision, policyViolations: [] };
  }
  const systemMode = await getSystemMode();
  const override = systemModeOverride({ mode: systemMode.mode, stale: systemMode.stale });
  if (override) {
    return { decision: override, policyViolations: [] };
  }
  return { decision: baseDecision, policyViolations: [] };
}
