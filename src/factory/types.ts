// Software-factory core types (plan 06 — Reeve Software-Factory Pipeline).
//
// This module is the real anchor that makes the `factory/` module boundary
// concrete (see CLAUDE.md "Module Dependency Rules" and .dependency-cruiser.cjs
// `factory-no-web` / `lower-layers-no-factory`). Phase 1 builds persistence, the
// comprehensiveness loop, and the intake surface on top of these types; this
// slice ships TYPES ONLY — no persistence, UI, or logic — so the boundary is
// enforceable before any behavior lands.
//
// `factory/` is a jobs-like control plane: it may import from domain/,
// persistence/, jobs/, and adapters/, but never from web/. The web-facing
// factory surface (`web/factory/`, Phase 1) follows the ordinary web/ rule
// (never a direct adapters/ import). These types are pure and import nothing.

// What a user submits to the factory. A TECH_SPEC is never a distinct kind — it
// is an OPTIONAL attachment on any submission (see FactorySubmission.techSpec),
// never required by the intake gate.
export type FactorySubmissionKind = 'spec' | 'feature_request' | 'bug';

// The lifecycle of a submission, start to finish. Ordering is documentary, not
// enforced here; the codified transition rules (Phase 1) own enforcement.
//   intake        — received; comprehensiveness review not yet run
//   needs_info    — the codified gate asked the user for more information
//   comprehensive — the codified gate accepted the submission as buildable
//   generating    — the module PR is being generated (Phase 2)
//   in_demo       — an ephemeral demo instance is provisioned for evaluation
//   approved      — the user approved the demo; awaiting the gated merge
//   merged        — the module PR merged under the Segregation-of-Duties gate
//   rejected      — closed without merging
export type FactorySubmissionStatus =
  | 'intake'
  | 'needs_info'
  | 'comprehensive'
  | 'generating'
  | 'in_demo'
  | 'approved'
  | 'merged'
  | 'rejected';

// The comprehensiveness gate's verdict for one review round. `comprehensive`
// promotes the submission; `needs_info` emits a structured question set to the
// user; `feedback` re-routes a generated module for changes without losing the
// submission thread (Phase 4).
export type FactoryReviewVerdict = 'comprehensive' | 'needs_info' | 'feedback';

// A single gap the codified comprehensiveness rules found. `ruleId` names the
// pure predicate that fired (the gate is codified rules, never an LLM); the LLM
// assist may only PROPOSE the human-readable `detail`.
export interface FactoryGap {
  readonly ruleId: string;
  readonly detail: string;
}

// The outcome of one comprehensiveness review round: the verdict plus every gap
// that kept it from `comprehensive`. Deterministic over a given submission —
// the same input yields the same verdict, independent of any LLM.
export interface FactoryReview {
  readonly round: number;
  readonly verdict: FactoryReviewVerdict;
  readonly gaps: readonly FactoryGap[];
}

// A submission as the factory core sees it. `techSpec` is always optional. This
// is the domain shape; the persisted row (Phase 1) adds id/tenant/audit columns.
export interface FactorySubmission {
  readonly kind: FactorySubmissionKind;
  readonly title: string;
  readonly body: string;
  // Optional, NEVER required — the intake gate must accept a submission with no
  // tech spec.
  readonly techSpec?: string;
  readonly status: FactorySubmissionStatus;
}
