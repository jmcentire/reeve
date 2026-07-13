// Canonical software-factory value types (plan 06, Phase 1).
//
// These literal unions + the gap shape are the single source of truth for
// the factory's kind / status / verdict vocabulary. They live in domain/
// (pure, imports nothing) because BOTH the lower layers that may not import
// factory/ (persistence/ can only import domain/ + pg; the domain gate
// src/domain/factory/comprehensiveness.ts) AND the factory/ control plane
// need them. src/factory/types.ts re-exports these so nothing drifts.
//
// The module-boundary rules forbid domain/ and persistence/ from importing
// src/factory/ (see .dependency-cruiser.cjs `lower-layers-no-factory`), so
// lifting the shared vocabulary here is the only place all layers can reach.

// What a user submits. A TECH SPEC is never a distinct kind — it is an
// optional attachment on any submission, never required by the intake gate.
export type FactorySubmissionKind = 'spec' | 'feature_request' | 'bug';

export const FACTORY_SUBMISSION_KINDS: readonly FactorySubmissionKind[] = [
  'spec',
  'feature_request',
  'bug',
];

// The lifecycle of a submission, start to finish. Ordering is documentary;
// the codified transition rules own enforcement.
export type FactorySubmissionStatus =
  | 'intake'
  | 'needs_info'
  | 'comprehensive'
  | 'generating'
  | 'in_demo'
  | 'approved'
  // The submitter reviewed the generated module and asked for changes (Phase 4
  // feedback verdict); the thread re-routes to regeneration without being lost.
  | 'changes_requested'
  | 'merged'
  | 'rejected';

export const FACTORY_SUBMISSION_STATUSES: readonly FactorySubmissionStatus[] = [
  'intake',
  'needs_info',
  'comprehensive',
  'generating',
  'in_demo',
  'approved',
  'changes_requested',
  'merged',
  'rejected',
];

// The comprehensiveness gate's verdict for one review round. `comprehensive`
// promotes the submission; `needs_info` emits a structured question set;
// `feedback` re-routes a generated module for changes (Phase 4).
export type FactoryReviewVerdict = 'comprehensive' | 'needs_info' | 'feedback';

// A single gap the codified comprehensiveness rules found. `ruleId` names the
// pure predicate that fired (the gate is codified rules, never an LLM); a
// future LLM assist may only PROPOSE the human-readable `detail`.
export interface FactoryGap {
  readonly ruleId: string;
  readonly detail: string;
}

// A structured question derived deterministically from a gap, surfaced to the
// user when the gate hits the autonomous round cap with unresolved gaps.
export interface FactoryInfoQuestion {
  readonly ruleId: string;
  readonly question: string;
}
