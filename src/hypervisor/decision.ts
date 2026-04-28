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

import { meetsConfidenceThreshold } from './confidence.js';
import type { ReviewClass } from './review-classes.js';

export type Phase = 1 | 2 | 3;

export type Decision =
  | { readonly kind: 'ship'; readonly reason: string }
  | { readonly kind: 'queue'; readonly reason: string }
  | { readonly kind: 'reject'; readonly reason: string };

export interface SignetPreflight {
  readonly allowed: boolean;
  readonly reason?: string;
}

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
