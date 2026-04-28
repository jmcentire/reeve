// Confidence thresholds per review class. The hypervisor uses these
// in Phase 3 to decide whether a 'standard' action ships unattended
// or queues for review.
//
// Routine ships unconditionally (threshold 0). Sensitive and restricted
// have a threshold > 1 — unreachable, since confidence is in [0, 1].
// That keeps "queues regardless of confidence" expressible inside the
// same predicate without a special case.

import type { ReviewClass } from './review-classes.js';

// 1.01 is a synthetic "never ships" marker. confidence is always in
// [0, 1], so any comparison "confidence >= 1.01" is necessarily false.
const NEVER_AUTOSHIPS = 1.01;

export const CONFIDENCE_THRESHOLDS: Record<ReviewClass, number> = {
  routine: 0,
  standard: 0.75,
  sensitive: NEVER_AUTOSHIPS,
  restricted: NEVER_AUTOSHIPS,
};

export function meetsConfidenceThreshold(reviewClass: ReviewClass, confidence: number): boolean {
  return confidence >= CONFIDENCE_THRESHOLDS[reviewClass];
}
