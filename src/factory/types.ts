// Software-factory core types (plan 06 — Reeve Software-Factory Pipeline).
//
// This module is the real anchor that makes the `factory/` module boundary
// concrete (see CLAUDE.md "Module Dependency Rules" and .dependency-cruiser.cjs
// `factory-not-web` / `lower-layers-no-factory`). Phase 1 builds persistence,
// the comprehensiveness loop, and the intake surface on top of these types.
//
// The shared VALUE vocabulary (kind / status / verdict / gap) now lives in
// domain/factory/types.ts — the single source of truth — because the lower
// layers that may NOT import factory/ (persistence/, and the pure domain gate)
// also need it. This module re-exports that vocabulary so factory/ code keeps
// importing it from here, and adds the factory-plane INTERFACES that compose it.
//
// `factory/` is a jobs-like control plane: it may import from domain/,
// persistence/, jobs/, and adapters/, but never from web/. The web-facing
// factory surface (`web/factory/`, Phase 1) follows the ordinary web/ rule
// (never a direct adapters/ import).

export type {
  FactoryGap,
  FactoryInfoQuestion,
  FactoryReviewVerdict,
  FactorySubmissionKind,
  FactorySubmissionStatus,
} from '../domain/factory/types.js';
export {
  FACTORY_SUBMISSION_KINDS,
  FACTORY_SUBMISSION_STATUSES,
} from '../domain/factory/types.js';

import type {
  FactoryGap,
  FactoryReviewVerdict,
  FactorySubmissionKind,
  FactorySubmissionStatus,
} from '../domain/factory/types.js';

// The outcome of one comprehensiveness review round: the verdict plus every
// gap that kept it from `comprehensive`. Deterministic over a given
// submission — the same input yields the same verdict, independent of any LLM.
export interface FactoryReview {
  readonly round: number;
  readonly verdict: FactoryReviewVerdict;
  readonly gaps: readonly FactoryGap[];
}

// A submission as the factory core sees it. `techSpec` is always optional.
// This is the domain shape; the persisted row (src/persistence/factory-
// submissions.ts) adds id/tenant/audit columns and the discrete intake fields.
export interface FactorySubmission {
  readonly kind: FactorySubmissionKind;
  readonly title: string;
  // Optional, NEVER required — the intake gate must accept a submission with
  // no tech spec.
  readonly techSpec?: string;
  readonly status: FactorySubmissionStatus;
}
